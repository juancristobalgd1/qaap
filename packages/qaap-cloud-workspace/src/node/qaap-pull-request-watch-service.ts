// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { nls } from '@theia/core/lib/common/nls';
import {
    createPullRequestAutofixState,
    diffPullRequestWatch,
    mergePullRequestWatchPendingEvents,
    parseAgentWatchPullRequestSignal,
    parsePullRequestWatchTarget,
    pullRequestWatchUrl,
    QAAP_PR_AUTOFIX_LIFETIME_ATTEMPTS,
    type QaapPullRequestAutofixState,
    type QaapPullRequestAutofixStopReason,
    type QaapPullRequestWatch,
    type QaapPullRequestWatchCheck,
    type QaapPullRequestWatchComment,
    type QaapPullRequestWatchEvent,
    type QaapPullRequestWatchRequest,
    type QaapPullRequestWatchReview,
    type QaapPullRequestWatchSnapshot,
    type QaapStartPullRequestWatchBody,
} from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import {
    createGithubIssueComment,
    mergeGithubPullRequest,
    fetchGithubActionsJobLogTail,
    fetchGithubCheckRunAnnotations,
    fetchGithubCollaboratorPermission,
    fetchGithubPullRequestChecks,
    fetchGithubPullRequestComments,
    fetchGithubPullRequestRecord,
    fetchGithubPullRequestReviewRecords,
    GithubApiError,
    type QaapGithubCheckRunAnnotation,
    type QaapGithubCollaboratorPermission,
    type QaapGithubJobLogTail,
    type QaapGithubPullRequestRecord,
} from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QAAP_SKIP_AUTH_USER_LOGIN } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import { isQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QaapHostedProjectResolver } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import type { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { isGoalLoopActive } from '../common/qaap-agent-goal-loop';
import {
    buildCiCheckExcerpt,
    buildPullRequestAutofixStopComment,
    buildPullRequestConflictMessage,
    buildPullRequestWakeMessage,
    classifyPullRequestWatchAuthor,
    cleanCiLogTail,
    describePullRequestAutofixStop,
    isConversationPullRequestAutofixEnabled,
    isPullRequestAutofixEnabled,
    isPullRequestWatchHumanRequest,
    QAAP_PR_AUTOFIX_MAX_EXCERPT_CHECKS,
    resolvePullRequestAutofixMaxActive,
    resolvePullRequestAutofixMaxAttempts,
    resolvePullRequestAutofixSettleMs,
} from '../common/qaap-pull-request-autofix';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapPullRequestWatchRecordOptions } from './qaap-agent-conversation-store-pr-watch';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';
import { QaapTaskPullRequestService, type QaapPullRequestBaseMergeOutcome, type QaapPullRequestBaseMergePreparation } from './qaap-task-pull-request-service';
import { QaapWebPushService } from './qaap-web-push-service';
import { conversationHeads, type QaapAgentConversationHead } from './qaap-tracked-conversation-map';

/** Default polling interval for watched pull requests (60 s). */
export const QAAP_PR_WATCH_DEFAULT_INTERVAL_MS = 60_000;
/** Floor for `QAAP_PR_WATCH_INTERVAL_MS` so a misconfiguration cannot hammer GitHub. */
export const QAAP_PR_WATCH_MIN_INTERVAL_MS = 15_000;
/** Maximum agent wakes per conversation per rolling hour. */
export const QAAP_PR_WATCH_MAX_WAKES_PER_HOUR = 6;
const QAAP_PR_WATCH_WAKE_WINDOW_MS = 60 * 60 * 1000;
/** Stop watching after this many consecutive auth/not-found failures. */
export const QAAP_PR_WATCH_MAX_CONSECUTIVE_FAILURES = 3;
/**
 * How long a watch waits silently for its owner's token before it reports the sign-in pause. A per-tenant backend
 * only learns the token from the owner's next request, so right after a restart or deploy the token is briefly
 * unknown although the GitHub session is fine; only a token GitHub rejects (401) pauses at once.
 */
export const QAAP_PR_WATCH_MISSING_TOKEN_GRACE_MS = 15 * 60_000;
/** An autofix pull request with nothing in flight is polled this often instead of every minute. */
export const QAAP_PR_AUTOFIX_IDLE_INTERVAL_MS = 5 * 60_000;
/** The busy probe keeps a tenant awake for an autofix loop at most this long after the head last moved. */
export const QAAP_PR_AUTOFIX_BUSY_CEILING_MS = 2 * 60 * 60_000;
/** A new head without any check reported yet counts as "CI pending" this long (workflows can start late). */
const QAAP_PR_AUTOFIX_CHECKS_GRACE_MS = 15 * 60_000;
/** A head that moved this recently keeps the autofix poll at the fast interval. */
const QAAP_PR_AUTOFIX_HOT_AFTER_PUSH_MS = 10 * 60_000;
/** How long a collaborator permission answer is reused. */
const PERMISSION_CACHE_MS = 10 * 60_000;
/** Polls on which a settled conflict that could not be pushed for a passing reason is pushed again. */
const QAAP_PR_CONFLICT_PUSH_RETRIES = 5;
/** A task pull request last updated longer ago is not armed by itself (turning the flag on never wakes old PRs). */
export const QAAP_PR_AUTOFIX_ARM_MAX_AGE_MS = 24 * 60 * 60_000;
/** A task pull request updated within this window is "fresh": CI already red on it is still acted on when armed. */
const QAAP_PR_AUTOFIX_FRESH_PR_MS = 10 * 60_000;
/** Bytes of a job log streamed tail kept before cleaning. */
const JOB_LOG_TAIL_BYTES = 64 * 1024;

/** Route-level error carrying an HTTP status code for the endpoint. */
export class QaapPullRequestWatchError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = 'QaapPullRequestWatchError';
    }
}

/** GitHub REST calls made by {@link QaapPullRequestWatchService}; replaced wholesale in specs. */
export interface QaapPullRequestWatchGithub {
    getPull(token: string, owner: string, repo: string, pullNumber: number): Promise<QaapGithubPullRequestRecord>;
    getChecks(token: string, owner: string, repo: string, sha: string): Promise<readonly QaapPullRequestWatchCheck[]>;
    getReviews(token: string, owner: string, repo: string, pullNumber: number): Promise<readonly QaapPullRequestWatchReview[]>;
    getComments(token: string, owner: string, repo: string, pullNumber: number): Promise<readonly QaapPullRequestWatchComment[]>;
    getPermission(token: string, owner: string, repo: string, login: string): Promise<QaapGithubCollaboratorPermission>;
    getAnnotations(token: string, owner: string, repo: string, checkRunId: number): Promise<readonly QaapGithubCheckRunAnnotation[]>;
    getJobLogTail(token: string, owner: string, repo: string, jobId: number): Promise<QaapGithubJobLogTail>;
    createComment(token: string, owner: string, repo: string, issueNumber: number, body: string): Promise<void>;
    merge(token: string, owner: string, repo: string, pullNumber: number, sha: string): Promise<{ readonly merged: boolean; readonly message: string }>;
}

const DEFAULT_GITHUB: QaapPullRequestWatchGithub = {
    getPull: (token, owner, repo, pullNumber) => fetchGithubPullRequestRecord(token, owner, repo, pullNumber),
    getChecks: (token, owner, repo, sha) => fetchGithubPullRequestChecks(token, owner, repo, sha),
    getReviews: (token, owner, repo, pullNumber) => fetchGithubPullRequestReviewRecords(token, owner, repo, pullNumber),
    getComments: (token, owner, repo, pullNumber) => fetchGithubPullRequestComments(token, owner, repo, pullNumber),
    getPermission: (token, owner, repo, login) => fetchGithubCollaboratorPermission(token, owner, repo, login),
    getAnnotations: (token, owner, repo, checkRunId) => fetchGithubCheckRunAnnotations(token, owner, repo, checkRunId, 10),
    getJobLogTail: (token, owner, repo, jobId) => fetchGithubActionsJobLogTail(token, owner, repo, jobId, JOB_LOG_TAIL_BYTES),
    createComment: async (token, owner, repo, issueNumber, body) => {
        await createGithubIssueComment(token, owner, repo, issueNumber, body);
    },
    merge: (token, owner, repo, number, sha) => mergeGithubPullRequest(token, { owner, repo, number, sha }),
};

/** Resolves `QAAP_PR_WATCH_INTERVAL_MS`, floored at {@link QAAP_PR_WATCH_MIN_INTERVAL_MS}. */
export function resolvePullRequestWatchIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const configured = Number.parseInt(env.QAAP_PR_WATCH_INTERVAL_MS?.trim() ?? '', 10);
    if (Number.isInteger(configured) && configured > 0) {
        return Math.max(QAAP_PR_WATCH_MIN_INTERVAL_MS, configured);
    }
    return QAAP_PR_WATCH_DEFAULT_INTERVAL_MS;
}

/** Extracts the `@@QAAP:WATCH_PR@@` target from an agent message (content or trailing text segment). */
export function extractAgentWatchPullRequestRequest(message: QaapAgentMessage | undefined): QaapPullRequestWatchRequest | undefined {
    if (!message || message.role !== 'agent') {
        return undefined;
    }
    if (message.content?.trim()) {
        const fromContent = parseAgentWatchPullRequestSignal(message.content);
        if (fromContent) {
            return fromContent;
        }
    }
    const segments = message.segments ?? [];
    for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i];
        if (segment.type === 'text' && segment.content?.trim()) {
            const fromSegment = parseAgentWatchPullRequestSignal(segment.content);
            if (fromSegment) {
                return fromSegment;
            }
        }
    }
    return undefined;
}

function sameLogin(a: string | undefined, b: string | undefined): boolean {
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function sameRepository(a: { readonly owner: string; readonly repo: string }, b: { readonly owner: string; readonly repo: string }): boolean {
    return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

/** Key-sorted JSON, so two equal watch states compare equal whatever order their fields were spread in. */
function stableJson(value: unknown): string {
    return JSON.stringify(value, (_key, item: unknown) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
            return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
        }
        return item;
    });
}

/** What one autofix poll decided, recorded at once. */
interface QaapAutofixPollOutcome {
    readonly watch: QaapPullRequestWatch;
    readonly notes: readonly string[];
    readonly persistNow?: boolean;
}

/**
 * Polls GitHub pull requests watched by conversations and wakes the conversation's agent when
 * checks finish or a review/comment arrives. State is persisted on `conv.pullRequestWatch` so
 * watches survive backend restarts.
 *
 * With `QAAP_PR_AUTOFIX` on, the pull request Qaap opened for a task is watched in `autofix` mode
 * (doc/qaap-pr-autofix.md): a failed CI run on a commit Qaap pushed, or a review or comment from
 * someone with write access, wakes the agent to fix it, up to a cap of attempts; then the pull
 * request goes back to the user ("Needs you"). Reviews and comments from anyone else never reach
 * the agent, in either mode.
 */
@injectable()
export class QaapPullRequestWatchService implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapTaskPullRequestService) @optional()
    protected readonly taskPullRequests: QaapTaskPullRequestService | undefined;

    @inject(QaapHostedProjectResolver) @optional()
    protected readonly projectResolver: QaapHostedProjectResolver | undefined;

    @inject(QaapWebPushService) @optional()
    protected readonly push: QaapWebPushService | undefined;

    @inject(QaapBackgroundWorkGate) @optional()
    protected readonly workGate: QaapBackgroundWorkGate | undefined;

    @inject(QaapConversationWorktreeService) @optional()
    protected readonly worktrees: QaapConversationWorktreeService | undefined;

    /** The user's autofix default for conversations without an explicit choice. */
    @inject(QaapGitPreferencesStore) @optional()
    protected readonly gitPreferences: QaapGitPreferencesStore | undefined;

    protected github: QaapPullRequestWatchGithub = DEFAULT_GITHUB;
    protected sweepTimer: ReturnType<typeof setInterval> | undefined;
    /** Conversations currently being polled — prevents overlapping sweeps on the same thread. */
    protected readonly inFlight = new Set<string>();
    /** Agent message ids already inspected for `@@QAAP:WATCH_PR@@` in this process. */
    protected readonly processedMarkerMessages = new Set<string>();
    /** Last poll per conversation in this process (a poll that changed nothing writes nothing). */
    protected readonly lastPolledAt = new Map<string, number>();
    /** Conversations holding an autofix wake slot while their CI excerpts download (owner-wide limit). */
    protected readonly autofixWakeReservations = new Set<string>();
        /** `owner/repo:login` → collaborator permission and when it was read. */
    protected readonly permissionCache = new Map<string, { readonly permission: QaapGithubCollaboratorPermission; readonly at: number }>();

    @postConstruct()
    protected init(): void {
        this.store.onDidChange(event => this.onConversationEvent(event));
        this.workGate?.onDidResume(() => { void this.sweep(); });
    }

    onStart(): void {
        this.store.whenReady().then(() => {
            this.sweepTimer = setInterval(() => {
                void this.sweep();
            }, this.intervalMs());
            this.sweepTimer.unref?.();
        }).catch(error => {
            console.warn('[qaap-pr-watch] startup failed:', error);
        });
    }

    onStop(): void {
        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }
    }

    protected intervalMs(): number {
        return resolvePullRequestWatchIntervalMs();
    }

    protected now(): number {
        return Date.now();
    }

    /** The autofix loop runs: `QAAP_PR_AUTOFIX` on and task pull requests on. */
    isAutofixAvailable(): boolean {
        return isPullRequestAutofixEnabled() && !!this.taskPullRequests && this.taskPullRequests.isEnabled();
    }

    protected onConversationEvent(event: QaapAgentConversationEvent): void {
        if (event.type !== 'updated' && event.type !== 'message') {
            return;
        }
        const conversationId = event.type === 'updated' ? event.conversation.id : event.conversationId;
        const conv = this.store.get(conversationId);
        if (!conv || !isQaapConversationWritableHere(conv)) {
            return;
        }
        this.syncAutofixArming(conv);
        if (conv.status === 'streaming') {
            return;
        }
        const lastAgent = [...conv.messages].reverse().find(message => message.role === 'agent');
        if (!lastAgent || lastAgent.runActive || this.processedMarkerMessages.has(lastAgent.id)) {
            return;
        }
        if (conv.pullRequestWatch?.sourceMessageId === lastAgent.id) {
            this.processedMarkerMessages.add(lastAgent.id);
            return;
        }
        const request = extractAgentWatchPullRequestRequest(lastAgent);
        if (!request) {
            return;
        }
        this.processedMarkerMessages.add(lastAgent.id);
        void this.startWatch(conversationId, {
            number: request.number,
            owner: request.owner,
            repo: request.repo,
            startedBy: 'agent',
            sourceMessageId: lastAgent.id,
        }).catch(error => {
            console.warn(`[qaap-pr-watch] did not start a watch from the agent marker on ${conversationId}:`, error instanceof Error ? error.message : error);
        });
    }

    /**
     * Arms, upgrades or disarms the autofix watch of the task pull request. A watch the user started on
     * another pull request keeps the slot; one the agent started gives it up. A pull request whose watch
     * was stopped (merged, closed, error, user) is never re-armed by itself, except after the user turned
     * the per-conversation switch back on.
     */
    protected syncAutofixArming(conv: QaapAgentConversation): void {
        if (!this.isAutofixAvailable() || conv.archived) {
            return;
        }
        const pr = conv.taskPullRequest;
        if (!pr?.number) {
            return;
        }
        const watch = conv.pullRequestWatch;
        const samePullRequest = !!watch && watch.number === pr.number && sameRepository(watch, pr);
        if (!isConversationPullRequestAutofixEnabled(conv, this.gitPreferences?.get(conv.ownerLogin).autofixByDefault)) {
            if (watch?.mode === 'autofix' && watch.state === 'watching') {
                this.store.recordPullRequestWatch(conv.id, { ...watch, state: 'stopped', stopReason: 'autofix-off', pendingEvents: undefined }, {
                    traceNote: nls.localize('qaap/prAutofix/noticeOff', 'Autofix is off for pull request #{0}.', String(watch.number)),
                    traceNotice: true,
                });
            }
            return;
        }
        const reEnabled = !!watch && samePullRequest && watch.state === 'stopped' && watch.stopReason === 'autofix-off';
        // Turning the flag on must not wake weeks-old pull requests: only recent ones arm by themselves.
        if (!reEnabled && this.now() - pr.updatedAt > QAAP_PR_AUTOFIX_ARM_MAX_AGE_MS && !(watch?.state === 'watching' && watch.mode === 'autofix')) {
            return;
        }
        if (watch?.state === 'watching') {
            if (samePullRequest && watch.mode === 'autofix') {
                return;
            }
            if (samePullRequest && watch.startedBy === 'user') {
                this.armAutofix(conv, pr.owner, pr.repo, pr.number, watch);
            } else if (samePullRequest || watch.mode === 'autofix' || watch.startedBy !== 'user') {
                // An agent-started watch (or one on an older task PR) gives the slot to a fresh loop: never inherits it.
                this.armAutofix(conv, pr.owner, pr.repo, pr.number, undefined, this.now() - pr.updatedAt > QAAP_PR_AUTOFIX_FRESH_PR_MS);
            }
            return;
        }
        if (watch && samePullRequest && !reEnabled) {
            return;
        }
        // Re-enabled by the user: act on the current state. Otherwise CI already red on an older PR is not "new".
        this.armAutofix(conv, pr.owner, pr.repo, pr.number, undefined, !reEnabled && this.now() - pr.updatedAt > QAAP_PR_AUTOFIX_FRESH_PR_MS
            ? pr.headSha : undefined);
    }

    /** The user's choice in Settings, else the deployment's. */
    protected maxAttemptsFor(conv: Pick<QaapAgentConversation, 'ownerLogin'>): number {
        return this.gitPreferences?.get(conv.ownerLogin).autofixMaxAttempts ?? resolvePullRequestAutofixMaxAttempts();
    }

    protected armAutofix(
        conv: QaapAgentConversation, owner: string, repo: string, number: number, upgrade?: QaapPullRequestWatch,
        alreadyReported?: string | boolean,
    ): void {
        const maxAttempts = this.maxAttemptsFor(conv);
        const reportedHead = alreadyReported === true ? conv.taskPullRequest?.headSha : alreadyReported || undefined;
        const watch: QaapPullRequestWatch = upgrade
            ? { ...upgrade, mode: 'autofix', autofix: createPullRequestAutofixState(maxAttempts) }
            : {
                owner,
                repo,
                number,
                url: pullRequestWatchUrl({ owner, repo, number }),
                startedAt: this.now(),
                startedBy: 'task-pr',
                state: 'watching',
                mode: 'autofix',
                autofix: createPullRequestAutofixState(maxAttempts),
                lastSeen: { reviewIds: [], commentIds: [], ...(reportedHead ? { checksFailedReportedFor: reportedHead } : {}) },
            };
        this.store.recordPullRequestWatch(conv.id, watch, {
            traceNote: nls.localize('qaap/prAutofix/noticeArmed',
                'Qaap will fix failed CI and reviews on pull request #{0} by itself (up to {1} attempts in a row).',
                String(number), String(maxAttempts)),
            traceNotice: true,
        });
        if (this.sweepTimer) {
            void this.pollConversation(conv.id, this.now(), true);
        }
    }

    /** Starts watching a pull request on `conversationId`. Throws {@link QaapPullRequestWatchError} on invalid input. */
    async startWatch(
        conversationId: string,
        options: QaapStartPullRequestWatchBody & { readonly startedBy?: 'agent' | 'user'; readonly sourceMessageId?: string } = {},
    ): Promise<QaapAgentConversation> {
        const conv = this.store.get(conversationId);
        if (!conv) {
            throw new QaapPullRequestWatchError(404, 'Conversation not found.');
        }
        const current = conv.pullRequestWatch;
        const autofixActive = current?.state === 'watching' && current.mode === 'autofix';
        if (options.startedBy === 'agent' && autofixActive) {
            // A marker (possibly written under the influence of an injected CI log) never replaces the autofix loop.
            throw new QaapPullRequestWatchError(409, 'This conversation already watches its task pull request.');
        }
        const target = await this.resolveTarget(conv, options);
        const taskPr = conv.taskPullRequest;
        if (options.startedBy === 'agent' && this.isAutofixAvailable() && taskPr?.number === target.number && sameRepository(taskPr, target)) {
            // The task pull request belongs to the autofix loop and its switch; a marker never watches it around them.
            throw new QaapPullRequestWatchError(409, 'The task pull request is watched by autofix.');
        }
        if (options.startedBy === 'agent' && (options.owner || options.repo || options.url)) {
            const own = conv.taskPullRequest ?? await this.resolveRepository(conv).catch(() => undefined);
            if (!own || !sameRepository(own, target)) {
                throw new QaapPullRequestWatchError(403, 'The agent can only watch pull requests of its own repository.');
            }
        }
        if (autofixActive && current && current.number === target.number && sameRepository(current, target)) {
            return conv;
        }
        const now = this.now();
        const watch: QaapPullRequestWatch = {
            owner: target.owner,
            repo: target.repo,
            number: target.number,
            url: pullRequestWatchUrl(target),
            startedAt: now,
            startedBy: options.startedBy ?? 'user',
            state: 'watching',
            lastSeen: { reviewIds: [], commentIds: [] },
            ...(options.sourceMessageId ? { sourceMessageId: options.sourceMessageId } : {}),
        };
        const updated = this.store.recordPullRequestWatch(conversationId, watch);
        if (!updated) {
            throw new QaapPullRequestWatchError(404, 'Conversation not found.');
        }
        // In production (poller running), capture the baseline right away instead of waiting a full minute.
        if (this.sweepTimer) {
            void this.pollConversation(conversationId, now, true);
        }
        return updated;
    }

    /**
     * Stops watching the pull request on `conversationId`, clearing any pending events. The user stopping
     * an autofix watch turns "Fix CI and reviews automatically" off for the conversation.
     */
    stopWatch(
        conversationId: string,
        reason: NonNullable<QaapPullRequestWatch['stopReason']> = 'user',
        notice?: string,
    ): QaapAgentConversation | undefined {
        const conv = this.store.get(conversationId);
        if (!conv) {
            return undefined;
        }
        const current = conv.pullRequestWatch;
        if (!current) {
            return conv;
        }
        const autofixOff = reason === 'user' && current.mode === 'autofix';
        const stopped: QaapPullRequestWatch = {
            ...current,
            state: 'stopped',
            stopReason: autofixOff ? 'autofix-off' : reason,
            pendingEvents: undefined,
            ...(reason === 'user' ? { lastError: undefined } : {}),
        };
        const updated = this.store.recordPullRequestWatch(
            conversationId,
            stopped,
            notice ? { traceNote: notice, traceNotice: true } : undefined,
        );
        if (autofixOff && conv.taskPullRequestAutofix !== false) {
            return this.store.update(conversationId, { taskPullRequestAutofix: false }) ?? updated;
        }
        return updated;
    }

    /**
     * "Merge when ready" of the task's pull request. It belongs to that one pull request: the next one starts with it off,
     * since in many projects a merge is a release.
     */
    setMergeWhenReady(conversationId: string, enabled: boolean): QaapAgentConversation {
        const watch = this.store.get(conversationId)?.pullRequestWatch;
        if (!watch || watch.state !== 'watching' || watch.mode !== 'autofix') {
            throw new QaapPullRequestWatchError(409, nls.localize('qaap/prMerge/notWatched', 'Qaap can only merge the pull request it opened for this task, while it watches it.'));
        }
        const number = String(watch.number);
        const updated = this.store.recordPullRequestWatch(conversationId, { ...watch, mergeWhenReady: enabled || undefined }, {
            traceNote: enabled
                ? nls.localize('qaap/prMerge/noticeOn', 'Qaap will merge pull request #{0} once every check passes.', number)
                : nls.localize('qaap/prMerge/noticeOff', 'Qaap will not merge pull request #{0}: that is up to you.', number),
            traceNotice: true,
            persistNow: true,
        });
        if (!updated) {
            throw new QaapPullRequestWatchError(404, 'Conversation not found.');
        }
        if (enabled && this.sweepTimer) {
            void this.pollConversation(conversationId, this.now(), true);
        }
        return updated;
    }

    /** "Retry autofix": the loop starts over (attempts at zero) and the current red CI is reported again. */
    async retryAutofix(conversationId: string): Promise<QaapAgentConversation> {
        const conv = this.store.get(conversationId);
        const watch = conv?.pullRequestWatch;
        if (!conv) {
            throw new QaapPullRequestWatchError(404, 'Conversation not found.');
        }
        if (!watch || watch.state !== 'watching' || watch.mode !== 'autofix' || !watch.autofix) {
            throw new QaapPullRequestWatchError(409, 'This conversation has no autofix loop to retry.');
        }
        const autofix = watch.autofix;
        const next: QaapPullRequestWatch = {
            ...watch,
            autofix: {
                ...autofix,
                state: 'active',
                stopReason: undefined,
                stoppedAt: undefined,
                attempts: 0,
                botAttempts: 0,
                lifetimeAttempts: autofix.stopReason === 'lifetime-limit' ? 0 : autofix.lifetimeAttempts,
                lastAttemptMessageId: autofix.baseMerge ? autofix.lastAttemptMessageId : undefined,
                conflictTakenFor: undefined,
                conflictHandedBack: undefined,
                passedStreak: 0,
            },
            // Empty (not absent: absent means "a watch saved before this field" and counts a red head as reported).
            lastSeen: { ...watch.lastSeen, checksFailedReportedFor: '' },
        };
        const updated = this.store.recordPullRequestWatch(conversationId, next, {
            traceNote: nls.localize('qaap/prAutofix/noticeRetry', 'Autofix restarted on pull request #{0}.', String(watch.number)),
            traceNotice: true,
        });
        if (!updated) {
            throw new QaapPullRequestWatchError(404, 'Conversation not found.');
        }
        void this.pollConversation(conversationId, this.now(), true);
        return updated;
    }

    /** Polls every conversation currently watching a pull request. Never wakes more than once per conversation per sweep. */
    async sweep(now: number = this.now()): Promise<void> {
        const watchingIds: string[] = [];
        for (const conv of conversationHeads(this.store.conversations)) {
            if (!conv.archived && conv.pullRequestWatch?.state === 'watching') {
                watchingIds.push(conv.id);
            }
        }
        for (const id of watchingIds) {
            await this.pollConversation(id, now);
        }
    }

    /**
     * True while an autofix loop waits for something it can act on without the user: CI running on a
     * commit Qaap pushed, or events queued for the agent, within {@link QAAP_PR_AUTOFIX_BUSY_CEILING_MS}
     * of the last push. The tenant busy probe reports it so the idle reaper does not freeze the poller.
     */
    hasUnattendedAutofixWork(now: number = this.now()): boolean {
        if (!this.isAutofixAvailable()) {
            return false;
        }
        for (const conv of conversationHeads(this.store.conversations)) {
            const watch = conv.pullRequestWatch;
            const autofix = watch?.autofix;
            if (conv.archived || !watch || watch.state !== 'watching' || watch.mode !== 'autofix' || !autofix
                || autofix.state !== 'active' || watch.pausedForToken || !isQaapConversationWritableHere(conv)) {
                continue;
            }
            // A conflict can come long after the last push: what the agent settled of it counts from its attempt.
            const since = Math.max(autofix.headSeenAt ?? watch.startedAt, autofix.baseMerge ? autofix.lastAttemptAt ?? 0 : 0);
            if (now - since > QAAP_PR_AUTOFIX_BUSY_CEILING_MS || !this.resolveToken(conv)) {
                continue;
            }
            if (this.isAutofixWaitingOnGithub(watch, autofix, now)) {
                return true;
            }
        }
        return false;
    }

    protected isAutofixWaitingOnGithub(watch: QaapPullRequestWatch, autofix: QaapPullRequestAutofixState, now: number): boolean {
        const checks = watch.lastSeen.checks;
        return checks === 'pending'
            || ((checks === undefined || checks === 'none') && now - (autofix.headSeenAt ?? watch.startedAt) < QAAP_PR_AUTOFIX_CHECKS_GRACE_MS)
            || (watch.pendingEvents?.length ?? 0) > 0
            // One more green poll and it is merged.
            || (!!watch.mergeWhenReady && checks === 'passed' && (autofix.passedStreak ?? 0) < 2)
            // Settled by the agent, not pushed yet.
            || autofix.baseMerge !== undefined
            || autofix.humanEventAt !== undefined;
    }

    /** Autofix watches with nothing in flight are polled every {@link QAAP_PR_AUTOFIX_IDLE_INTERVAL_MS}. */
    protected isPollDue(conversationId: string, watch: QaapPullRequestWatch, now: number): boolean {
        const last = this.lastPolledAt.get(conversationId) ?? watch.lastPolledAt;
        if (last === undefined) {
            return true;
        }
        const autofix = watch.autofix;
        const hot = watch.mode !== 'autofix' || !autofix
            || this.isAutofixWaitingOnGithub(watch, autofix, now)
            || autofix.lastAttemptMessageId !== undefined
            || now - (autofix.headSeenAt ?? watch.startedAt) < QAAP_PR_AUTOFIX_HOT_AFTER_PUSH_MS;
        const interval = hot ? this.intervalMs() : Math.max(this.intervalMs(), QAAP_PR_AUTOFIX_IDLE_INTERVAL_MS);
        // The sweep timer fires every interval: allow a little slack so a poll is not skipped by milliseconds.
        return now - last >= interval - 2_000;
    }

    /** Polls one watched conversation. Serialized per conversation via {@link inFlight}. */
    async pollConversation(conversationId: string, now: number = this.now(), force = false): Promise<void> {
        if (this.inFlight.has(conversationId)) {
            return;
        }
        // Deploy drain / shutdown: no GitHub reads and no agent wake-ups; the next sweep (or the restart) polls again.
        if (this.workGate?.shouldStartNewWork() === false) {
            return;
        }
        const conv = this.store.get(conversationId);
        const watch = conv?.pullRequestWatch;
        if (!conv || conv.archived || !watch || watch.state !== 'watching') {
            return;
        }
        // A copy whose lease the other side holds is only displayed here: its polls could not wake the agent and would use up attempts.
        if (!isQaapConversationWritableHere(conv)) {
            return;
        }
        if (watch.mode === 'autofix' && !this.isAutofixAvailable()) {
            return;
        }
        if (!force && !this.isPollDue(conversationId, watch, now)) {
            return;
        }
        this.inFlight.add(conversationId);
        let token: string | undefined;
        try {
            await this.taskPullRequests?.prepareOwnerToken(conv.ownerLogin);
            token = this.resolveToken(conv);
            if (!token) {
                if (this.hasTokenBeenMissingPastGrace(conversationId, now)) {
                    this.pauseForToken(conversationId, watch);
                }
                return;
            }
            this.tokenMissingSince.delete(conversationId);
            const pull = await this.github.getPull(token, watch.owner, watch.repo, watch.number);
            this.lastPolledAt.set(conversationId, now);
            const prState: QaapPullRequestWatchSnapshot['prState'] = pull.merged ? 'merged' : pull.state;
            const url = pull.url || watch.url || pullRequestWatchUrl(watch);

            if (prState !== 'open') {
                const terminalDiff = diffPullRequestWatch(watch, {
                    prState,
                    headSha: pull.headSha,
                    checks: [],
                    reviews: [],
                    comments: [],
                });
                // Re-read the conversation after the async GitHub call so a turn that started
                // while `getPull` was in flight never loses its working directory.
                const latestConv = this.store.get(conversationId);
                if (!this.isCurrentWatch(latestConv?.pullRequestWatch, watch)) {
                    return;
                }
                let cleanedWorktree = false;
                if (prState === 'merged' && watch.mode !== 'notify'
                    && latestConv
                    && latestConv.worktreeBranch
                    && latestConv.parallelBaseCwd
                    && latestConv.cwd !== latestConv.parallelBaseCwd
                    && latestConv.status !== 'streaming'
                    && !(latestConv.pendingUserMessages?.length)
                    && pull.headSha
                    && this.worktrees?.removeCleanWorktreeAfterMerge) {
                    const cleanup = await this.worktrees.removeCleanWorktreeAfterMerge({
                        worktreePath: latestConv.cwd,
                        branch: latestConv.worktreeBranch,
                        baseCwd: latestConv.parallelBaseCwd,
                        mergedHeadSha: pull.headSha,
                    }).catch(() => 'dirty' as const);
                    cleanedWorktree = cleanup === 'removed';
                }
                const notice = prState === 'merged'
                    ? (cleanedWorktree
                        ? nls.localize('qaap/prWatch/noticeMergedCleaned', 'Pull request #{0} was merged — cleaned up worktree and stopped watching.', String(watch.number))
                        : nls.localize('qaap/prWatch/noticeMerged', 'Pull request #{0} was merged — stopped watching.', String(watch.number)))
                    : nls.localize('qaap/prWatch/noticeClosed', 'Pull request #{0} was closed — stopped watching.', String(watch.number));
                const stopped: QaapPullRequestWatch = {
                    ...watch,
                    url,
                    state: 'stopped',
                    stopReason: prState,
                    lastSeen: terminalDiff.lastSeen,
                    pendingEvents: undefined,
                    lastPolledAt: now,
                    lastError: undefined,
                    consecutiveFailures: 0,
                    pausedForToken: undefined,
                };
                this.store.recordPullRequestWatch(conversationId, stopped, { traceNote: notice, traceNotice: true });
                // The task's own pull request is finished too: its state on the task must say so (a later turn starts a new one).
                this.taskPullRequests?.recordFinishedPullRequest(conversationId, { owner: watch.owner, repo: watch.repo, number: watch.number }, prState);
                if (watch.mode === 'notify') {
                    this.notifyOwner(conv, stopped, notice);
                }
                return;
            }

            const [checks, reviews, comments] = await Promise.all([
                pull.headSha ? this.github.getChecks(token, watch.owner, watch.repo, pull.headSha) : Promise.resolve([]),
                this.github.getReviews(token, watch.owner, watch.repo, watch.number),
                this.github.getComments(token, watch.owner, watch.repo, watch.number),
            ]);
            const diff = diffPullRequestWatch(watch, {
                prState: 'open',
                headSha: pull.headSha,
                baseSha: pull.baseSha,
                mergeable: pull.mergeable,
                checks,
                reviews,
                comments,
            });
            const trusted = await this.filterTrustedEvents(conv, watch, token, diff.events, now);

            // Re-read after async GitHub calls in case the user stopped the watch mid-poll.
            const fresh = this.store.get(conversationId);
            if (!fresh || !this.isCurrentWatch(fresh.pullRequestWatch, watch)) {
                return;
            }
            const currentWatch = fresh.pullRequestWatch;
            this.syncLinkedDraft(fresh, watch, pull.draft);
            if (currentWatch.pausedForToken) {
                // Supersedes the "paused until you sign in" note in the transcript, which would otherwise stay.
                this.store.recordPullRequestWatch(conversationId, { ...currentWatch, pausedForToken: undefined }, {
                    traceNote: nls.localize('qaap/prWatch/noticeResumed', 'Watching pull request #{0} again.', String(currentWatch.number)),
                    traceNotice: true,
                });
            }
            const baseNext: QaapPullRequestWatch = {
                ...currentWatch,
                url,
                lastSeen: { ...diff.lastSeen, ...(pull.draft ? { draft: true } : {}), ...(pull.mergeableState === 'blocked' ? { blocked: true } : {}) },
                lastPolledAt: now,
                lastError: undefined,
                consecutiveFailures: 0,
                pausedForToken: undefined,
            };
            if (currentWatch.mode === 'notify') {
                const number = String(currentWatch.number);
                const notes: string[] = [];
                if (trusted.events.some(event => event.kind === 'checks-failed')) {
                    notes.push(nls.localize('qaap/prWatch/failedNotice', 'Checks failed on PR #{0}.', number));
                } else if (trusted.events.some(event => event.kind === 'checks-passed')
                    || (!currentWatch.lastSeen.prState && diff.lastSeen.checks === 'passed')) {
                    notes.push(nls.localize('qaap/prWatch/passedNotice', 'Checks passed on PR #{0}.', number));
                }
                if (trusted.events.some(event => event.kind === 'review' || event.kind === 'comment')) {
                    notes.push(nls.localize('qaap/prWatch/reviewNotice', 'New feedback on PR #{0}.', number));
                }
                if (trusted.events.some(event => event.kind === 'conflict')) {
                    notes.push(nls.localize('qaap/prWatch/conflictNotice', 'PR #{0} has a merge conflict.', number));
                }
                this.recordWatch(conversationId, currentWatch, baseNext, this.notesOption(notes));
                if (notes.length) {
                    this.notifyOwner(fresh, currentWatch, notes.join(' '));
                }
            } else if (currentWatch.mode === 'autofix') {
                if (await this.finishConflictAttempt(fresh, now)) {
                    // The head just moved: the next poll judges it.
                    return;
                }
                await this.handleAutofixPoll(fresh, baseNext, trusted.events, trusted.ignored, pull, token, now);
                await this.startConflictAttempt(conversationId, pull, now);
                await this.mergeIfReady(conversationId, pull, reviews, token, now);
            } else {
                this.handleWatchPoll(fresh, baseNext, trusted.events, trusted.ignored, now);
            }
        } catch (error) {
            if (error instanceof GithubApiError && error.rateLimited) {
                // Respect GitHub rate limits: skip this sweep without counting against failure limit.
                return;
            }
            const latest = this.store.get(conversationId)?.pullRequestWatch;
            if (!this.isCurrentWatch(latest, watch)) {
                return;
            }
            if (error instanceof GithubApiError && error.status === 401) {
                // A rejected token is not a broken watch: wait for the next sign-in instead of counting failures.
                if (token) {
                    this.taskPullRequests?.forgetOwnerToken(conv.ownerLogin, token);
                }
                this.pauseForToken(conversationId, latest);
                return;
            }
            if (error instanceof GithubApiError && (error.status === 403 || error.status === 404)) {
                this.recordPollFailure(conversationId, latest, error.message);
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            this.recordWatch(conversationId, latest, { ...latest, lastError: message });
        } finally {
            this.inFlight.delete(conversationId);
        }
    }

    /** Manual (`watch` mode) handling: every trusted event wakes the agent, within the hourly wake budget. */
    protected handleWatchPoll(
        conv: QaapAgentConversation,
        baseNext: QaapPullRequestWatch,
        events: readonly QaapPullRequestWatchEvent[],
        ignored: number,
        now: number,
    ): void {
        const conversationId = conv.id;
        const current = conv.pullRequestWatch!;
        const notes = ignored ? [this.untrustedNote(baseNext, ignored)] : [];
        const allEvents = mergePullRequestWatchPendingEvents(current.pendingEvents, events);
        if (allEvents.length === 0) {
            this.recordWatch(conversationId, current, { ...baseNext, pendingEvents: undefined }, this.notesOption(notes));
            return;
        }
        if (!this.isQuiescent(conv)) {
            this.recordWatch(conversationId, current, { ...baseNext, pendingEvents: allEvents }, this.notesOption(notes));
            return;
        }
        const recentWakes = (current.recentWakes ?? []).filter(at => now - at < QAAP_PR_WATCH_WAKE_WINDOW_MS);
        if (recentWakes.length >= QAAP_PR_WATCH_MAX_WAKES_PER_HOUR) {
            this.recordWatch(conversationId, current, {
                ...baseNext,
                pendingEvents: allEvents,
                recentWakes,
                lastError: 'wake budget',
            }, this.notesOption(notes));
            return;
        }
        // Persist the cleared pending queue and wake timestamp before posting so a synchronous
        // store event or restart cannot double-wake for the same events.
        this.store.recordPullRequestWatch(conversationId, {
            ...baseNext,
            pendingEvents: undefined,
            recentWakes: [...recentWakes, now],
        }, { ...this.notesOption(notes), persistNow: true });
        this.postWake(conv, buildPullRequestWakeMessage({ number: current.number, mode: 'watch', events: allEvents }), { mode: 'watch' });
    }

    /**
     * Autofix handling. Decides, in order: head and conflict tracking, the green-run reset, the user
     * writing in the conversation, the verdict on the last attempt (no new commit = "Needs you"),
     * which events are actionable, and whether the agent can be woken now.
     */
    protected async handleAutofixPoll(
        conv: QaapAgentConversation,
        baseNext: QaapPullRequestWatch,
        events: readonly QaapPullRequestWatchEvent[],
        ignored: number,
        pull: QaapGithubPullRequestRecord,
        token: string,
        now: number,
    ): Promise<void> {
        const conversationId = conv.id;
        const current = conv.pullRequestWatch!;
        const pr = conv.taskPullRequest;
        if (!pr?.number) {
            // Between a failed sync that moved to a new branch and its new PR: wait, the next PR re-arms the loop.
            return;
        }
        if (!this.isAutofixEligible(conv, current, pull)) {
            this.store.recordPullRequestWatch(conversationId, {
                ...baseNext,
                state: 'stopped',
                stopReason: 'error',
                pendingEvents: undefined,
                lastError: 'not the task pull request',
            }, {
                traceNote: nls.localize('qaap/prAutofix/noticeIneligible',
                    'Autofix stopped: pull request #{0} is no longer the task\'s own pull request (fork, other branch or other author).',
                    String(current.number)),
                traceNotice: true,
            });
            return;
        }
        const notes: string[] = [];
        const headSha = pull.headSha;
        let autofix: QaapPullRequestAutofixState = current.autofix ?? createPullRequestAutofixState(this.maxAttemptsFor(conv));
        if (autofix.maxAttempts !== this.maxAttemptsFor(conv)) {
            // Changed in Settings since the loop was armed.
            autofix = { ...autofix, maxAttempts: this.maxAttemptsFor(conv) };
        }
        if (headSha && headSha !== autofix.headSha) {
            autofix = { ...autofix, headSha, headSeenAt: now, passedStreak: 0 };
        }

        if (baseNext.lastSeen.mergeable === false) {
            if (!autofix.conflict) {
                autofix = { ...autofix, conflict: { ...(headSha ? { headSha } : {}), ...(pull.baseSha ? { baseSha: pull.baseSha } : {}), at: now } };
                notes.push(nls.localize('qaap/prAutofix/noticeConflict', 'Pull request #{0} has a merge conflict with its base branch.', String(current.number)));
            }
        } else if (baseNext.lastSeen.mergeable === true && autofix.conflict) {
            autofix = { ...autofix, conflict: undefined, conflictHandedBack: undefined };
        }

        const checks = baseNext.lastSeen.checks;
        if (checks === 'passed') {
            const passedStreak = Math.min((autofix.passedStreak ?? 0) + 1, 2);
            autofix = { ...autofix, passedStreak };
            // Two green polls in a row (late workflows can still appear after the first) reset the attempts.
            // Not while there is a conflict: these checks are of before it, and say nothing of how settling it goes.
            if (passedStreak >= 2 && !autofix.conflict && !autofix.baseMerge && (autofix.attempts > 0 || this.isResumableStop(autofix))) {
                autofix = this.resumeAutofix(autofix);
            }
            if (passedStreak >= 2 && headSha && autofix.readyNotifiedFor !== headSha && !pull.draft && pull.mergeableState !== 'blocked'
                && !autofix.conflict && autofix.state === 'active') {
                autofix = { ...autofix, readyNotifiedFor: headSha };
                if (!current.mergeWhenReady) {
                    this.notifyOwner(conv, current, nls.localize('qaap/prAutofix/pushReady', 'Checks passed: ready to merge.'));
                }
            }
        } else if (checks === 'failed' || checks === 'pending') {
            autofix = { ...autofix, passedStreak: 0 };
        }

        if (ignored) {
            autofix = { ...autofix, ignoredUntrusted: (autofix.ignoredUntrusted ?? 0) + ignored };
            notes.push(this.untrustedNote(current, ignored));
        }

        const humanSince = Math.max(autofix.lastAttemptAt ?? 0, autofix.stoppedAt ?? 0, current.startedAt);
        if (this.userWroteSince(conv, humanSince)) {
            // A message sent by a person resets the bot budget too (a bot never does).
            if (autofix.botAttempts) {
                autofix = { ...autofix, botAttempts: 0 };
            }
            if (autofix.attempts > 0 || this.isResumableStop(autofix)) {
                autofix = this.resumeAutofix(autofix);
            }
        }

        let failedCheckNames: string[] = [];
        if (autofix.lastAttemptMessageId && this.isAttemptOver(conv) && this.attemptTurnFinished(conv, autofix.lastAttemptMessageId)) {
            const turnFailed = conv.status === 'failed';
            if (autofix.state === 'active' && (turnFailed || (autofix.lastAttemptKind === 'ci' && pr?.headSha === autofix.lastAttemptHeadSha))) {
                autofix = this.stopAutofix(autofix, 'no-change', now);
            }
            autofix = { ...autofix, lastAttemptMessageId: undefined, lastAttemptEndedAt: now };
        }

        let queue = [...(current.pendingEvents ?? [])].filter((event): event is QaapPullRequestWatchEvent =>
            typeof event !== 'string' && (event.kind !== 'checks-failed' || event.headSha === headSha));
        for (const event of events) {
            if (event.kind === 'checks-failed') {
                failedCheckNames = event.checks.map(check => check.name);
                if (event.headSha !== headSha) {
                    continue;
                }
                if (!event.checks.some(check => check.actionable)) {
                    notes.push(nls.localize('qaap/prAutofix/noticeNotActionable',
                        'Checks on pull request #{0} ended without a code failure ({1}): autofix does not act on these.',
                        String(current.number), event.checks.map(check => `${check.name}: ${check.conclusion ?? 'failed'}`).join(', ')));
                    continue;
                }
                queue = mergePullRequestWatchPendingEvents(queue, [event]) as QaapPullRequestWatchEvent[];
            } else if ((event.kind === 'review' || event.kind === 'comment') && isPullRequestWatchHumanRequest(event)) {
                if (event.viaOwnerMention && this.writtenDuringAttempt(event.createdAt, autofix)) {
                    // The agent may hold the owner's credentials (`gh`, GitHub MCP): an `@qaap` written while a fix turn
                    // ran could be the agent prompting itself.
                    continue;
                }
                if (event.viaOwnerMention && autofix.state !== 'active') {
                    // Only Retry or a message typed in Qaap resumes a stopped loop, never a comment the agent could write.
                    continue;
                }
                queue = mergePullRequestWatchPendingEvents(queue, [event]) as QaapPullRequestWatchEvent[];
                autofix = { ...autofix, humanEventAt: now };
            }
        }

        const outcome = await this.decideAutofixWake(conv, { ...baseNext, autofix }, queue, notes, failedCheckNames, token, now, current.lastSeen.headSha);
        if (!outcome) {
            return;
        }
        this.recordWatch(conversationId, current, outcome.watch, { ...this.notesOption(outcome.notes), ...(outcome.persistNow ? { persistNow: true } : {}) });
        await this.notifyStopIfNeeded(conversationId, outcome.watch, failedCheckNames, token);
    }

    /**
     * Has a conflict with the base branch settled, once per pair of commits: by Git alone when it can, else by the agent, as
     * one more attempt. Anything the agent cannot settle by editing a file goes to the user.
     */
    protected async startConflictAttempt(conversationId: string, pull: QaapGithubPullRequestRecord, now: number): Promise<void> {
        const pair = `${pull.headSha ?? ''}:${pull.baseSha ?? ''}`;
        const open = (): { conv: QaapAgentConversation; watch: QaapPullRequestWatch; autofix: QaapPullRequestAutofixState } | undefined => {
            const conv = this.store.get(conversationId);
            const watch = conv?.pullRequestWatch;
            const autofix = watch?.autofix;
            return conv && watch?.state === 'watching' && watch.mode === 'autofix' && autofix?.state === 'active' && autofix.conflict
                && autofix.conflictTakenFor !== pair && !autofix.baseMerge && !autofix.lastAttemptMessageId && !watch.pendingEvents?.length
                && pull.headSha && this.isAutofixEligible(conv, watch, pull)
                && this.isQuiescent(conv) && this.isSettled(conv)
                ? { conv, watch, autofix } : undefined;
        };
        const first = open();
        const baseBranch = pull.baseRef ?? first?.conv.taskPullRequest?.baseBranch;
        if (!first || !baseBranch || !this.taskPullRequests) {
            return;
        }
        const number = String(first.watch.number);
        const record = (autofix: Partial<QaapPullRequestAutofixState>, note?: string, extra: Partial<QaapPullRequestWatch> = {}): void => {
            const live = this.store.get(conversationId)?.pullRequestWatch;
            if (live?.autofix && live.state === 'watching' && live.number === first.watch.number) {
                this.store.recordPullRequestWatch(conversationId, { ...live, ...extra, autofix: { ...live.autofix, ...autofix } },
                    { ...(note ? { traceNote: note, traceNotice: true } : {}), persistNow: true });
            }
        };
        const handBack = (reason: string): void => {
            const note = nls.localize('qaap/prConflict/handBack', 'The conflict of pull request #{0} needs you: {1}', number, reason);
            const again = first.autofix.conflictHandedBack === note;
            record({ conflictTakenFor: pair, conflictHandedBack: note }, again ? undefined : note);
            if (!again) {
                this.notifyOwner(first.conv, first.watch, note);
            }
        };
        if (first.conv.taskPullRequest?.headSha !== pull.headSha) {
            // Qaap's own push can land around the read of GitHub: only a head seen on an earlier poll, with nothing pushed since
            // this one began, is of someone else.
            if (first.autofix.headSeenAt !== now && (first.conv.taskPullRequest?.updatedAt ?? 0) < now) {
                handBack(nls.localize('qaap/prConflict/foreign', 'someone else pushed to its branch, and this workspace does not have that.'));
            }
            return;
        }
        if (first.conv.autoApprove === false || first.conv.approvalPolicyId === 'request-approval') {
            handBack(nls.localize('qaap/prConflict/approval', 'this conversation asks before every tool, so nobody would answer.'));
            return;
        }
        if (first.autofix.lifetimeAttempts >= QAAP_PR_AUTOFIX_LIFETIME_ATTEMPTS || first.autofix.attempts >= first.autofix.maxAttempts) {
            record(this.stopAutofix(first.autofix, first.autofix.attempts >= first.autofix.maxAttempts ? 'max-attempts' : 'lifetime-limit', now));
            return;
        }
        const recentWakes = (first.watch.recentWakes ?? []).filter(at => now - at < QAAP_PR_WATCH_WAKE_WINDOW_MS);
        if (recentWakes.length >= QAAP_PR_WATCH_MAX_WAKES_PER_HOUR || this.activeAutofixTurns(first.conv) >= resolvePullRequestAutofixMaxActive()) {
            return;
        }
        this.autofixWakeReservations.add(conversationId);
        let prepared: QaapPullRequestBaseMergePreparation;
        try {
            prepared = await this.taskPullRequests.prepareBaseMerge(conversationId, baseBranch);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            if (this.taskPullRequests.isRetryable(error)) {
                record({}, undefined, { lastError: reason });
            } else {
                handBack(reason);
            }
            return;
        } finally {
            this.autofixWakeReservations.delete(conversationId);
        }
        if (prepared.kind === 'pushed') {
            record({ conflictTakenFor: pair }, nls.localize('qaap/prConflict/mergedAlone', 'Qaap merged {0} into pull request #{1}: Git could settle it by itself.', baseBranch, number));
            return;
        }
        if (prepared.kind === 'unsupported') {
            handBack(prepared.tooMany
                ? nls.localize('qaap/prConflict/tooMany', 'it is in {0} files.', String(prepared.files.length))
                : nls.localize('qaap/prConflict/unsupported', 'it is not text that can be merged ({0}).', prepared.files.slice(0, 5).join(', ')));
            return;
        }
        const last = open();
        if (!last) {
            // The user wrote, or stopped it, while the files were prepared: the next poll starts over.
            return;
        }
        const attempt = last.autofix.attempts + 1;
        // Durable before the turn starts, so a restart never replays it uncounted.
        record({
            attempts: attempt, lifetimeAttempts: last.autofix.lifetimeAttempts + 1, lastAttemptAt: now, lastAttemptKind: 'conflict', lastAttemptHeadSha: prepared.headSha,
            lastAttemptMessageId: undefined, conflictTakenFor: pair, baseMerge: { branch: baseBranch, baseSha: prepared.baseSha, headSha: prepared.headSha },
        }, undefined, { recentWakes: [...recentWakes, now] });
        const posted = this.postWake(this.store.get(conversationId) ?? last.conv, buildPullRequestConflictMessage({
            number: last.watch.number, attempt, maxAttempts: last.autofix.maxAttempts, baseBranch, baseSha: prepared.baseSha, directory: prepared.directory, files: prepared.files,
        }), { mode: 'autofix', attempt });
        const wake = posted && [...posted.messages].reverse().find(message => message.role === 'user' && message.pullRequestWake);
        // Not started: taken again on the next poll, as one more attempt, so that the limit still ends it.
        record(wake ? { lastAttemptMessageId: wake.id } : { baseMerge: undefined, conflictTakenFor: undefined });
    }

    /**
     * Once the turn that settled a conflict is over, has the result pushed. `true` when it dealt with that turn, whatever came
     * of it: a commit on the branch, another try after the pull request moved, or a question for the user.
     */
    protected async finishConflictAttempt(conv: QaapAgentConversation, now: number): Promise<boolean> {
        const watch = conv.pullRequestWatch;
        const autofix = watch?.autofix;
        if (!watch || !autofix?.baseMerge || !this.taskPullRequests) {
            return false;
        }
        const { baseMerge, lastAttemptMessageId } = autofix;
        if (!this.isAttemptOver(conv) || lastAttemptMessageId && !this.attemptTurnFinished(conv, lastAttemptMessageId)) {
            return false;
        }
        if (!lastAttemptMessageId) {
            // Qaap stopped between counting the attempt and starting its turn: the agent never had the files.
            this.store.recordPullRequestWatch(conv.id, { ...watch, autofix: { ...autofix, baseMerge: undefined, conflictTakenFor: undefined } }, { persistNow: true });
            return true;
        }
        const number = String(watch.number);
        let outcome: QaapPullRequestBaseMergeOutcome | undefined;
        let failure: string | undefined;
        let retry = false;
        // What a turn left half done is never pushed, even without a marker.
        const cut = this.wasTurnCut(conv, lastAttemptMessageId);
        try {
            outcome = cut ? undefined : await this.taskPullRequests.finishBaseMerge(conv.id, baseMerge.branch, baseMerge);
        } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
            retry = this.taskPullRequests.isRetryable(error) && (baseMerge.failures ?? 0) < QAAP_PR_CONFLICT_PUSH_RETRIES;
        }
        const live = this.store.get(conv.id)?.pullRequestWatch;
        if (!live?.autofix || !this.isCurrentWatch(live, watch)) {
            return true;
        }
        if (retry) {
            this.store.recordPullRequestWatch(conv.id, {
                ...live, lastPolledAt: now, lastError: failure, autofix: { ...live.autofix, baseMerge: { ...baseMerge, failures: (baseMerge.failures ?? 0) + 1 } },
            }, { persistNow: true });
            return true;
        }
        let next: QaapPullRequestAutofixState = { ...live.autofix, baseMerge: undefined, lastAttemptMessageId: undefined, lastAttemptEndedAt: now };
        let note: string;
        if (outcome?.kind === 'pushed') {
            next = { ...next, conflict: undefined, conflictHandedBack: undefined };
            note = nls.localize('qaap/prConflict/settled', 'The conflict of pull request #{0} with {1} is settled and pushed. Its checks run again.', number, baseMerge.branch)
                + (outcome.kept.length ? ` ${nls.localize('qaap/prConflict/kept', 'This workspace keeps its own text of {0}, which has other edits.', outcome.kept.join(', '))}` : '');
        } else if (outcome?.kind === 'stale') {
            next = { ...next, conflictTakenFor: undefined };
            note = nls.localize('qaap/prConflict/stale', 'Pull request #{0} changed while its conflict was being settled: Qaap starts over.', number);
        } else {
            next = this.stopAutofix(next, 'no-change', now);
            note = cut
                ? nls.localize('qaap/prConflict/cut', 'The turn that settled the conflict of pull request #{0} did not finish: nothing of it was pushed.', number)
                : outcome?.kind === 'unresolved'
                ? nls.localize('qaap/prConflict/unresolved', 'The agent left part of the conflict of pull request #{0} for you to decide.', number)
                : outcome?.kind === 'foreign'
                ? nls.localize('qaap/prConflict/pushedMeanwhile', 'Someone else pushed to pull request #{0} while its conflict was being settled: nothing was pushed over it.', number)
                : nls.localize('qaap/prConflict/failed', 'The settled conflict of pull request #{0} could not be pushed: {1}', number, failure ?? '');
            this.notifyOwner(conv, live, note);
        }
        this.store.recordPullRequestWatch(conv.id, { ...live, autofix: { ...next, ...(next.stoppedAt ? { notifiedStopAt: next.stoppedAt } : {}) } },
            { traceNote: note, traceNotice: true, persistNow: true });
        return true;
    }

    /** Whether the turn of a wake failed or was stopped, also when the user has had other turns since. */
    protected wasTurnCut(conv: QaapAgentConversation, wakeMessageId: string): boolean {
        const from = conv.messages.findIndex(message => message.id === wakeMessageId) + 1;
        const next = conv.messages.findIndex((message, index) => index >= from && message.role === 'user');
        if (next < 0 && conv.status === 'failed') {
            return true;
        }
        const replies = conv.messages.slice(from, next < 0 ? undefined : next).filter(message => message.role === 'agent');
        return replies.length === 0 || replies.some(message => !!message.error || !!message.traceEvents?.some(event => event.type === 'run_cancelled'));
    }

    /**
     * Merges the task's pull request when the user asked for it and nothing is left: every check green on two polls of the
     * commit Qaap pushed, GitHub itself says it can be merged, nobody with write access asks for changes, and the agent has
     * nothing to do on it. The merge names that commit, so one pushed meanwhile is never merged unseen.
     */
    protected async mergeIfReady(
        conversationId: string, pull: QaapGithubPullRequestRecord, reviews: readonly QaapPullRequestWatchReview[], token: string, now: number,
    ): Promise<void> {
        const ready = (): { conv: QaapAgentConversation; watch: QaapPullRequestWatch; headSha: string } | undefined => {
            const conv = this.store.get(conversationId);
            const watch = conv?.pullRequestWatch;
            const autofix = watch?.autofix;
            const headSha = pull.headSha;
            return conv && watch?.state === 'watching' && watch.mode === 'autofix' && watch.mergeWhenReady && autofix?.state === 'active' && headSha
                && watch.lastSeen.checks === 'passed' && (autofix.passedStreak ?? 0) >= 2 && !autofix.conflict && autofix.humanEventAt === undefined
                && !watch.pendingEvents?.length && watch.lastSeen.headSha === headSha && conv.taskPullRequest?.headSha === headSha
                && !pull.draft && pull.mergeable === true && (pull.mergeableState === 'clean' || pull.mergeableState === 'has_hooks')
                && this.isAutofixEligible(conv, watch, pull) && this.isQuiescent(conv) && this.isSettled(conv)
                ? { conv, watch, headSha } : undefined;
        };
        const first = ready();
        if (!first || await this.hasChangesRequested(token, first.watch, reviews, now)) {
            return;
        }
        // The user may have turned it off, or written to the agent, while the reviewers were looked up.
        const last = ready();
        if (!last) {
            return;
        }
        const { owner, repo, number } = last.watch;
        const label = String(number);
        let failure: string | undefined;
        try {
            const result = await this.github.merge(token, owner, repo, number, last.headSha);
            failure = result.merged ? undefined : result.message;
        } catch (error) {
            failure = error instanceof Error ? error.message : String(error);
        }
        if (failure && /head branch was modified/i.test(failure)) {
            // Someone pushed in between: the next polls judge the new commit.
            return;
        }
        const watch = this.store.get(conversationId)?.pullRequestWatch;
        if (!watch || watch.number !== number || watch.state !== 'watching') {
            return;
        }
        const note = failure
            ? nls.localize('qaap/prMerge/noticeFailed', 'Qaap could not merge pull request #{0}: {1} Merging it is up to you.', label, failure)
            : nls.localize('qaap/prMerge/noticeMerged', 'Every check passed: Qaap merged pull request #{0}.', label);
        this.store.recordPullRequestWatch(conversationId, { ...watch, mergeWhenReady: undefined }, { traceNote: note, traceNotice: true, persistNow: true });
        this.notifyOwner(last.conv, watch, note);
        // Seen as merged (and its worktree cleaned) on the next sweep, not in five minutes.
        this.lastPolledAt.set(conversationId, 0);
    }

    /** Whether the last word of someone with write access is "changes requested". */
    protected async hasChangesRequested(token: string, watch: QaapPullRequestWatch, reviews: readonly QaapPullRequestWatchReview[], now: number): Promise<boolean> {
        const latest = new Map<string, QaapPullRequestWatchReview>();
        for (const review of [...reviews].sort((left, right) => left.id - right.id)) {
            if (/^(approved|changes_requested|dismissed)$/i.test(review.state)) {
                latest.set(review.author.toLowerCase(), review);
            }
        }
        for (const review of latest.values()) {
            if (/^changes_requested$/i.test(review.state)
                && (['OWNER', 'MEMBER', 'COLLABORATOR'].includes(review.authorAssociation ?? '') || await this.writeAccess(token, watch, review, now))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Wakes the agent when every gate is open, or records why not. Returns `undefined` when it already
     * recorded and posted the wake itself.
     */
    protected async decideAutofixWake(
        conv: QaapAgentConversation,
        next: QaapPullRequestWatch,
        queue: QaapPullRequestWatchEvent[],
        notes: string[],
        failedCheckNames: string[],
        token: string,
        now: number,
        previousHeadSha?: string,
    ): Promise<QaapAutofixPollOutcome | undefined> {
        let autofix = next.autofix!;
        const pr = conv.taskPullRequest;
        const headSha = next.lastSeen.headSha;
        const human = queue.filter(event => event.kind === 'review' || event.kind === 'comment');
        /** People with write access or the owner: the only ones who reset the count or resume a stopped loop. */
        const people = human.filter(event => !event.viaTrustedBot);
        let ci = [...queue].reverse().find(event => event.kind === 'checks-failed');
        const settled = this.isSettled(conv);
        const keep = (events: readonly QaapPullRequestWatchEvent[], extra: Partial<QaapPullRequestWatch> = {}): QaapAutofixPollOutcome => ({
            watch: { ...next, autofix, pendingEvents: events.length ? events : undefined, ...extra },
            notes,
        });

        if (ci && headSha !== pr?.headSha) {
            // Qaap's own push can land between this poll's GitHub read and now: call it foreign only once GitHub
            // reported the same head on the previous poll too, with no sync in flight.
            if (!settled || previousHeadSha !== headSha) {
                return keep(queue);
            }
            // CI of a commit Qaap did not push (someone pushed to the branch): never "fixed" from an outdated workspace.
            notes.push(nls.localize('qaap/prAutofix/noticeForeignHead',
                'CI failed on a commit Qaap did not push to pull request #{0}: autofix only fixes its own commits.', String(next.number)));
            queue = queue.filter(event => event !== ci);
            ci = undefined;
        }
        if (!ci && human.length === 0) {
            return keep(queue);
        }
        if (autofix.state !== 'active' && (people.length === 0 || autofix.stopReason === 'lifetime-limit' || autofix.stopReason === 'approval-required')) {
            return keep([]);
        }
        if (!this.isQuiescent(conv) || !settled) {
            return keep(queue);
        }
        if (conv.autoApprove === false || conv.approvalPolicyId === 'request-approval') {
            autofix = this.stopAutofix(autofix, 'approval-required', now);
            return keep([]);
        }
        const settleMs = resolvePullRequestAutofixSettleMs();
        if (human.length && autofix.humanEventAt !== undefined && now - autofix.humanEventAt < settleMs) {
            return keep(queue);
        }
        if (this.activeAutofixTurns(conv) >= resolvePullRequestAutofixMaxActive()) {
            return keep(queue, { lastError: 'autofix turns limit' });
        }
        const recentWakes = (next.recentWakes ?? []).filter(at => now - at < QAAP_PR_WATCH_WAKE_WINDOW_MS);
        if (recentWakes.length >= QAAP_PR_WATCH_MAX_WAKES_PER_HOUR) {
            return keep(queue, { recentWakes, lastError: 'wake budget' });
        }

        if (autofix.lifetimeAttempts >= QAAP_PR_AUTOFIX_LIFETIME_ATTEMPTS) {
            // Every wake counts here, reviews included: a comment loop can never run forever.
            autofix = this.stopAutofix(autofix, 'lifetime-limit', now);
            return keep([]);
        }
        if (people.length) {
            // A person with write access asked for something: they are in the loop, so the automatic count starts over,
            // and so does the bot budget.
            if (this.isResumableStop(autofix) && people.some(event => !event.viaOwnerMention)) {
                autofix = this.resumeAutofix(autofix);
            } else {
                autofix = { ...autofix, attempts: 0 };
            }
            autofix = { ...autofix, botAttempts: 0 };
        }
        if (ci && autofix.state !== 'active') {
            ci = undefined;
        }
        // Trusted bot reviews reach the agent only while the loop runs; they never reset or resume it.
        let deliveredHuman = autofix.state === 'active' ? human : people;
        // A wake of bot reviews alone spends the bot budget (so a bot and agent loop stops at the cap), not the CI count,
        // and is not a CI attempt. Green CI never resets the bot budget.
        const isBotOnly = (): boolean => !ci && deliveredHuman.length > 0 && deliveredHuman.every(event => !!event.viaTrustedBot);
        if (ci && autofix.attempts >= autofix.maxAttempts) {
            autofix = this.stopAutofix(autofix, 'max-attempts', now);
            ci = undefined;
            // A stopped loop takes no bot review either.
            deliveredHuman = deliveredHuman.filter(event => !event.viaTrustedBot);
        }
        if (isBotOnly() && (autofix.botAttempts ?? 0) >= autofix.maxAttempts) {
            autofix = this.stopAutofix(autofix, 'max-attempts', now);
            deliveredHuman = [];
        }
        if (ci && ci.kind === 'checks-failed') {
            failedCheckNames.splice(0, failedCheckNames.length, ...ci.checks.map(check => check.name));
        }
        const delivered: QaapPullRequestWatchEvent[] = [...(ci ? [ci] : []), ...deliveredHuman];
        if (delivered.length === 0) {
            return keep([]);
        }
        const counted = !!ci;
        const botCounted = isBotOnly();
        const attempt = counted ? autofix.attempts + 1 : botCounted ? (autofix.botAttempts ?? 0) + 1 : undefined;
        // Hold a slot while the excerpts download: concurrent polls of the same owner (arm, Retry, the sweep) all
        // passed the limit check above, so each counts the others' reservations when it checks again below.
        this.autofixWakeReservations.add(conv.id);
        let excerpts: Awaited<ReturnType<QaapPullRequestWatchService['collectCiExcerpts']>> | undefined;
        try {
            excerpts = ci && ci.kind === 'checks-failed' ? await this.collectCiExcerpts(token, next, ci.checks) : undefined;
        } finally {
            this.autofixWakeReservations.delete(conv.id);
        }

        const latest = this.store.get(conv.id);
        if (latest && this.activeAutofixTurns(latest) >= resolvePullRequestAutofixMaxActive()) {
            const live = latest.pullRequestWatch;
            if (live?.state === 'watching' && live.mode === 'autofix') {
                this.store.recordPullRequestWatch(conv.id, {
                    ...live,
                    pendingEvents: mergePullRequestWatchPendingEvents(live.pendingEvents, delivered),
                    lastError: 'autofix turns limit',
                });
            }
            return undefined;
        }
        if (!latest || latest.pullRequestWatch?.state !== 'watching' || latest.pullRequestWatch.mode !== 'autofix'
            || !this.isQuiescent(latest) || !this.isSettled(latest) || stableJson(latest.pullRequestWatch) !== stableJson(conv.pullRequestWatch)) {
            // Something changed while the excerpts downloaded (Stop, Retry, the user typing): never write the old
            // state over it. The events are reported again by the next poll only if still new, so keep them queued
            // on the latest state when it is still this loop.
            const live = latest?.pullRequestWatch;
            if (live?.state === 'watching' && live.mode === 'autofix') {
                this.store.recordPullRequestWatch(conv.id, { ...live, pendingEvents: mergePullRequestWatchPendingEvents(live.pendingEvents, delivered) });
            }
            return undefined;
        }
        autofix = {
            ...autofix,
            attempts: counted ? autofix.attempts + 1 : autofix.attempts,
            ...(botCounted ? { botAttempts: (autofix.botAttempts ?? 0) + 1 } : {}),
            lifetimeAttempts: autofix.lifetimeAttempts + 1,
            lastAttemptAt: now,
            lastAttemptKind: ci ? 'ci' : 'review',
            ...(headSha ? { lastAttemptHeadSha: headSha } : {}),
            lastAttemptMessageId: undefined,
            humanEventAt: undefined,
        };
        // The attempt is durable before its turn starts, so a restart can never replay it uncounted.
        this.store.recordPullRequestWatch(conv.id, { ...next, autofix, pendingEvents: undefined, recentWakes: [...recentWakes, now] }, {
            ...this.notesOption(notes),
            persistNow: true,
        });
        const message = buildPullRequestWakeMessage({
            number: next.number,
            mode: 'autofix',
            ...(attempt ? { attempt, maxAttempts: autofix.maxAttempts } : {}),
            events: delivered,
            ...(excerpts ? { excerpts } : {}),
        });
        const posted = this.postWake(latest, message, { mode: 'autofix', ...(attempt ? { attempt } : {}) });
        const wakeMessage = posted ? [...posted.messages].reverse().find(item => item.role === 'user' && item.pullRequestWake) : undefined;
        const after = this.store.get(conv.id)?.pullRequestWatch;
        if (wakeMessage && after?.autofix) {
            this.store.recordPullRequestWatch(conv.id, { ...after, autofix: { ...after.autofix, lastAttemptMessageId: wakeMessage.id } }, { persistNow: true });
        }
        return undefined;
    }

    /**
     * The pull request is still the one Qaap opened for this task: same repository (never a fork), task branch, and
     * the expected author. For a named owner the author is the owner. For a skip-auth owner (blank or
     * `QAAP_SKIP_AUTH_USER_LOGIN`, the desktop app) the author is the GitHub login recorded on the task pull request
     * when Qaap opened it; without that record a skip-auth owner fails closed, and a blank owner keeps the old rule.
     */
    protected isAutofixEligible(conv: QaapAgentConversation, watch: QaapPullRequestWatch, pull: QaapGithubPullRequestRecord): boolean {
        const pr = conv.taskPullRequest;
        if (!pr?.number || pr.number !== watch.number || !sameRepository(pr, watch)) {
            return false;
        }
        const repository = `${pr.owner}/${pr.repo}`.toLowerCase();
        if (pull.headRepoFullName?.toLowerCase() !== repository || pull.baseRepoFullName?.toLowerCase() !== repository) {
            return false;
        }
        if (pull.headRef !== pr.branch) {
            return false;
        }
        const owner = conv.ownerLogin?.trim() ?? '';
        const skipAuthOwner = !owner || owner.toLowerCase() === QAAP_SKIP_AUTH_USER_LOGIN.toLowerCase();
        if (skipAuthOwner) {
            return pr.authorLogin ? sameLogin(pull.authorLogin, pr.authorLogin) : !owner;
        }
        return sameLogin(pull.authorLogin, conv.ownerLogin);
    }

    protected isResumableStop(autofix: QaapPullRequestAutofixState): boolean {
        return autofix.state === 'needs-you' && (autofix.stopReason === 'max-attempts' || autofix.stopReason === 'no-change');
    }

    protected resumeAutofix(autofix: QaapPullRequestAutofixState): QaapPullRequestAutofixState {
        // A conflict that was given up is taken again: what the user wrote may settle it.
        const next = { ...autofix, attempts: 0, conflictTakenFor: undefined };
        return this.isResumableStop(autofix) ? { ...next, state: 'active', stopReason: undefined } : next;
    }

    protected stopAutofix(autofix: QaapPullRequestAutofixState, stopReason: QaapPullRequestAutofixStopReason, now: number): QaapPullRequestAutofixState {
        if (autofix.state === 'needs-you' && autofix.stopReason === stopReason) {
            return autofix;
        }
        return { ...autofix, state: 'needs-you', stopReason, stoppedAt: now, lastAttemptMessageId: undefined };
    }

    /** True when GitHub reports the pull request merged or closed. An unreadable pull request counts as open (the caller decides). */
    protected async pullRequestFinished(token: string, watch: QaapPullRequestWatch): Promise<boolean> {
        const pull = await this.github.getPull(token, watch.owner, watch.repo, watch.number);
        return !!pull.merged || pull.state === 'closed';
    }

    /**
     * Tells the owner once per stop: a transcript notice, a web push and one comment on the pull request
     * (Qaap's marker, no words from the agent). The "told" mark is written before anything is sent.
     */
    protected async notifyStopIfNeeded(conversationId: string, watch: QaapPullRequestWatch, failedCheckNames: readonly string[], token: string): Promise<void> {
        const autofix = watch.autofix;
        if (!autofix || autofix.state !== 'needs-you' || !autofix.stopReason || !autofix.stoppedAt || autofix.notifiedStopAt === autofix.stoppedAt) {
            return;
        }
        const reason = this.describeStopForOwner(autofix.stopReason, autofix.maxAttempts);
        const latest = this.store.get(conversationId);
        const latestWatch = latest?.pullRequestWatch;
        if (!latest || !latestWatch?.autofix) {
            return;
        }
        this.store.recordPullRequestWatch(conversationId, { ...latestWatch, autofix: { ...latestWatch.autofix, notifiedStopAt: autofix.stoppedAt } }, {
            traceNote: nls.localize('qaap/prAutofix/noticeStopped', 'Autofix stopped on pull request #{0}: {1} It needs you now.',
                String(watch.number), reason),
            traceNotice: true,
            persistNow: true,
        });
        if (autofix.stopReason === 'approval-required') {
            // Nothing was attempted: a notice in the transcript is enough (no push, no public comment, no red PR).
            return;
        }
        this.notifyOwner(latest, watch, reason);
        // Never comment on a pull request that was merged or closed meanwhile (this watch polls it only every few minutes).
        if (await this.pullRequestFinished(token, watch).catch(() => false)) {
            return;
        }
        try {
            await this.github.createComment(token, watch.owner, watch.repo, watch.number, buildPullRequestAutofixStopComment({
                reason: autofix.stopReason,
                maxAttempts: autofix.maxAttempts,
                failedChecks: failedCheckNames,
            }));
        } catch (error) {
            console.warn(`[qaap-pr-autofix] could not comment on ${watch.owner}/${watch.repo}#${watch.number}:`, error instanceof Error ? error.message : error);
        }
    }

    /**
     * The stop reason as Qaap shows it (transcript notice and web push), localized. The comment on GitHub keeps
     * {@link describePullRequestAutofixStop}, which is English on purpose.
     */
    protected describeStopForOwner(reason: QaapPullRequestAutofixStopReason, maxAttempts: number): string {
        switch (reason) {
            case 'max-attempts':
                return nls.localize('qaap/prAutofix/stopMaxAttempts', 'Qaap tried to fix this pull request {0} times in a row and stopped.', String(maxAttempts));
            case 'lifetime-limit':
                return nls.localize('qaap/prAutofix/stopLifetimeLimit',
                    'Qaap reached the total number of automatic fix attempts for this pull request and stopped.');
            case 'no-change':
                return nls.localize('qaap/prAutofix/stopNoChange', 'Qaap\'s last fix attempt did not change anything, so it stopped.');
            case 'approval-required':
                return nls.localize('qaap/prAutofix/stopApprovalRequired', 'Qaap did not start a fix: the task asks for approval on every tool call.');
        }
    }

    protected notifyOwner(conv: QaapAgentConversation, watch: QaapPullRequestWatch, body: string): void {
        if (!this.push) {
            return;
        }
        void this.push.notify({
            title: `Qaap: ${watch.owner}/${watch.repo}#${watch.number}`,
            body,
            kind: 'pull-request',
            tag: watch.mode === 'notify' ? `qaap-pr-watch:${conv.id}` : `qaap-pr-autofix:${conv.id}`,
            ...(conv.ownerLogin ? { userLogin: conv.ownerLogin } : {}),
            route: 'conversation',
            conversationId: conv.id,
            cwd: conv.parallelBaseCwd ?? conv.cwd,
        }).catch(error => {
            console.warn('[qaap-pr-autofix] push failed:', error);
        });
    }

    /** Excerpts of the first failed checks the agent can act on: summary, annotations and (GitHub Actions) the log tail. */
    protected async collectCiExcerpts(
        token: string,
        watch: QaapPullRequestWatch,
        checks: readonly { readonly name: string; readonly id?: number; readonly appSlug?: string; readonly outputTitle?: string;
            readonly outputSummary?: string; readonly annotationsCount?: number; readonly actionable: boolean }[],
    ): Promise<Map<string, string>> {
        const excerpts = new Map<string, string>();
        const picked = checks.filter(check => check.actionable).slice(0, QAAP_PR_AUTOFIX_MAX_EXCERPT_CHECKS);
        await Promise.all(picked.map(async check => {
            const annotations = check.id && (check.annotationsCount ?? 0) > 0
                ? await this.github.getAnnotations(token, watch.owner, watch.repo, check.id).catch(() => [])
                : [];
            let logTail: string | undefined;
            let logTruncated = false;
            if (check.id && check.appSlug === 'github-actions') {
                try {
                    const tail = await this.github.getJobLogTail(token, watch.owner, watch.repo, check.id);
                    logTail = cleanCiLogTail(tail.text);
                    logTruncated = tail.truncated;
                } catch (error) {
                    console.warn(`[qaap-pr-autofix] could not read the log of ${check.name}:`, error instanceof Error ? error.message : error);
                }
            }
            const excerpt = buildCiCheckExcerpt({
                ...(check.outputTitle ? { title: check.outputTitle } : {}),
                ...(check.outputSummary ? { summary: check.outputSummary } : {}),
                annotations,
                ...(logTail ? { logTail, logTruncated } : {}),
            });
            if (excerpt) {
                excerpts.set(check.name, excerpt);
            }
        }));
        return excerpts;
    }

    /**
     * The login whose text counts as the owner's (only with a leading `@qaap`). On a desktop skip-auth conversation
     * the owner is `_dev`, but the real user's `gh` credential opened the task pull request: when the watch is on that
     * pull request, its recorded author is the owner. Otherwise the conversation's own owner login.
     */
    protected effectiveOwnerLogin(conv: QaapAgentConversation, watch: QaapPullRequestWatch): string | undefined {
        const owner = conv.ownerLogin?.trim() ?? '';
        const pr = conv.taskPullRequest;
        const skipAuthOwner = !owner || owner.toLowerCase() === QAAP_SKIP_AUTH_USER_LOGIN.toLowerCase();
        if (skipAuthOwner && pr?.authorLogin && pr.number === watch.number && sameRepository(pr, watch)) {
            return pr.authorLogin;
        }
        return conv.ownerLogin;
    }

    /**
     * Keeps checks, conflicts and the reviews and comments of people with write access (or the owner's own
     * `@qaap …`). Trusted review bots (for example Codex review) are kept with `viaTrustedBot` in both modes.
     * Everyone else is counted in `ignored`; Qaap's own text and other bots are dropped silently.
     */
    protected async filterTrustedEvents(
        conv: QaapAgentConversation,
        watch: QaapPullRequestWatch,
        token: string,
        events: readonly QaapPullRequestWatchEvent[],
        now: number,
    ): Promise<{ readonly events: QaapPullRequestWatchEvent[]; readonly ignored: number }> {
        const trusted: QaapPullRequestWatchEvent[] = [];
        let ignored = 0;
        for (const event of events) {
            if (event.kind !== 'review' && event.kind !== 'comment') {
                trusted.push(event);
                continue;
            }
            const verdict = classifyPullRequestWatchAuthor(event, this.effectiveOwnerLogin(conv, watch));
            if (verdict === 'drop') {
                continue;
            }
            if (verdict === 'trusted-bot') {
                trusted.push({ ...event, viaTrustedBot: true });
                continue;
            }
            if (verdict === 'trusted') {
                // The owner's `@qaap …` only drives the autofix loop, which caps every wake; a plain watch keeps
                // ignoring the owner's own text (an agent holding the owner's credentials could write it).
                if (watch.mode === 'autofix') {
                    trusted.push({ ...event, viaOwnerMention: true });
                }
                continue;
            }
            const access = await this.writeAccess(token, watch, event, now);
            if (access) {
                trusted.push(event);
            } else {
                ignored++;
            }
        }
        return { events: trusted, ignored };
    }

    /**
     * Write access of a review or comment author. Only a definite answer is cached: a 404 (not a collaborator) is
     * `none`; any other failure aborts the poll (thrown) so the event is read again next time instead of being lost.
     * A watch on a repository where the owner's own token may not read permissions (a plain watch on an upstream
     * repository: 403) falls back to GitHub's `author_association`; the autofix loop stays fail-closed.
     */
    protected async writeAccess(token: string, watch: QaapPullRequestWatch, author: { readonly author: string; readonly authorAssociation?: string },
        now: number): Promise<boolean> {
        const key = `${watch.owner}/${watch.repo}:${author.author}`.toLowerCase();
        const cached = this.permissionCache.get(key);
        let permission = cached && now - cached.at < PERMISSION_CACHE_MS ? cached.permission : undefined;
        if (!permission) {
            try {
                permission = await this.github.getPermission(token, watch.owner, watch.repo, author.author);
            } catch (error) {
                if (error instanceof GithubApiError && error.status === 403 && !error.rateLimited) {
                    return watch.mode !== 'autofix' && ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(author.authorAssociation ?? '');
                }
                throw error;
            }
            this.permissionCache.set(key, { permission, at: now });
        }
        return permission === 'admin' || permission === 'write';
    }

    /** `createdAt` falls inside the last attempt's turn (from its wake until it was seen finished). */
    protected writtenDuringAttempt(createdAt: number | undefined, autofix: QaapPullRequestAutofixState): boolean {
        const from = autofix.lastAttemptAt;
        if (from === undefined) {
            return false;
        }
        if (createdAt === undefined) {
            // Unknown time: while a fix turn may be running, assume it was.
            return autofix.lastAttemptEndedAt === undefined || autofix.lastAttemptEndedAt < from;
        }
        if (createdAt < from) {
            return false;
        }
        const until = autofix.lastAttemptEndedAt !== undefined && autofix.lastAttemptEndedAt >= from ? autofix.lastAttemptEndedAt : Infinity;
        return createdAt <= until;
    }

    /** A user message a person sent from the composer after `since` (never one Qaap generated). */
    protected userWroteSince(conv: QaapAgentConversation, since: number): boolean {
        return conv.messages.some(message => message.role === 'user' && message.createdAt > since && message.sentByPerson === true
            && !message.pullRequestWake);
    }

    /** The wake message exists and an agent reply after it has finished (or the turn ended in `failed`). */
    protected attemptTurnFinished(conv: QaapAgentConversation, wakeMessageId: string): boolean {
        const index = conv.messages.findIndex(message => message.id === wakeMessageId);
        if (index < 0) {
            return true;
        }
        return conv.status === 'failed' || conv.messages.slice(index + 1).some(message => message.role === 'agent' && !message.runActive);
    }

    /**
     * The fix turn is over and its outcome can be judged: no run, queue or task left, and the task pull request
     * synced. Unlike {@link isQuiescent} (the gate for starting a turn) a `failed` conversation counts as over, so a
     * turn that exhausted its model fallbacks stops the loop (Retry) instead of leaving it active forever.
     */
    protected isAttemptOver(conv: QaapAgentConversation): boolean {
        if (conv.status === 'failed') {
            return (conv.pendingUserMessages?.length ?? 0) === 0
                && this.store.getActiveTaskIdsForConversation(conv.id).length === 0
                && this.isSettled(conv);
        }
        return this.isQuiescent(conv) && this.isSettled(conv);
    }

    /** Autofix turns of the same owner running right now, or about to start (a reserved wake), in other conversations. */
    protected activeAutofixTurns(conv: QaapAgentConversation): number {
        const owner = (conv.ownerLogin ?? '').toLowerCase();
        let active = 0;
        for (const other of conversationHeads(this.store.conversations)) {
            if (other.id === conv.id || (other.ownerLogin ?? '').toLowerCase() !== owner) {
                continue;
            }
            if (this.autofixWakeReservations.has(other.id)) {
                active++;
                continue;
            }
            if (other.status !== 'streaming') {
                continue;
            }
            // The transcript is read only for a streaming turn of the same owner.
            const messages = this.store.get(other.id)?.messages ?? [];
            const lastUser = [...messages].reverse().find(message => message.role === 'user');
            if (lastUser?.pullRequestWake?.mode === 'autofix') {
                active++;
            }
        }
        return active;
    }

    protected postWake(conv: QaapAgentConversation, content: string, wake: NonNullable<QaapAgentMessage['pullRequestWake']>): QaapAgentConversation | undefined {
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user');
        try {
            // Approval settings are the conversation's own (no override); questions are off: nobody is there to answer.
            return this.store.postUserMessage(
                conv.id,
                content,
                lastUser?.turnAgentId,
                lastUser?.turnAgentModel,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                { noMentionRouting: true, pullRequestWake: wake },
            );
        } catch (error) {
            console.warn(`[qaap-pr-watch] failed to wake conversation ${conv.id}:`, error);
            return undefined;
        }
    }

    protected isCurrentWatch(current: QaapPullRequestWatch | undefined, previous: QaapPullRequestWatch): current is QaapPullRequestWatch {
        return current?.state === 'watching' && current.startedAt === previous.startedAt && current.mode === previous.mode
            && current.number === previous.number && sameRepository(current, previous);
    }

    protected untrustedNote(watch: QaapPullRequestWatch, ignored: number): string {
        return nls.localize('qaap/prAutofix/noticeUntrusted',
            '{0} review(s) or comment(s) on pull request #{1} from people without write access to {2}/{3} were not passed to the agent.',
            String(ignored), String(watch.number), watch.owner, watch.repo);
    }

    protected notesOption(notes: readonly string[]): Pick<QaapPullRequestWatchRecordOptions, 'traceNote' | 'traceNotice'> {
        return notes.length ? { traceNote: notes.join('\n'), traceNotice: true } : {};
    }

    /**
     * Records `next` unless it only differs from `previous` by the poll time: an unchanged poll writes
     * nothing (no store event, so no task-PR sync is re-triggered every minute).
     */
    protected recordWatch(
        conversationId: string,
        previous: QaapPullRequestWatch,
        next: QaapPullRequestWatch,
        options: QaapPullRequestWatchRecordOptions = {},
    ): void {
        if (!options.traceNote && !options.persistNow && previous.lastPolledAt !== undefined
            && stableJson({ ...previous, lastPolledAt: undefined }) === stableJson({ ...next, lastPolledAt: undefined })) {
            return;
        }
        this.store.recordPullRequestWatch(conversationId, next, options);
    }

    /** Since when (this process) each conversation's poll found no owner token; cleared once one is found. */
    protected get tokenMissingSince(): Map<string, number> {
        const self = this as unknown as { tokenMissingSinceMap?: Map<string, number> };
        return self.tokenMissingSinceMap ??= new Map<string, number>();
    }

    /** True once a missing owner token outlasted {@link QAAP_PR_WATCH_MISSING_TOKEN_GRACE_MS} in this process. */
    protected hasTokenBeenMissingPastGrace(conversationId: string, now: number): boolean {
        const since = this.tokenMissingSince.get(conversationId);
        if (since === undefined) {
            this.tokenMissingSince.set(conversationId, now);
            return false;
        }
        return now - since >= QAAP_PR_WATCH_MISSING_TOKEN_GRACE_MS;
    }

    /** No usable token: polling waits for the next sign-in, without counting failures (B1 of the review). */
    protected pauseForToken(conversationId: string, watch: QaapPullRequestWatch): void {
        if (watch.pausedForToken) {
            return;
        }
        this.store.recordPullRequestWatch(conversationId, { ...watch, pausedForToken: true, lastError: 'no GitHub token' }, {
            traceNote: nls.localize('qaap/prWatch/noticePausedForToken',
                'Watching pull request #{0} is paused until you sign in to GitHub again.', String(watch.number)),
            traceNotice: true,
        });
    }

    protected recordPollFailure(conversationId: string, watch: QaapPullRequestWatch, reason: string): void {
        const failures = (watch.consecutiveFailures ?? 0) + 1;
        if (failures >= QAAP_PR_WATCH_MAX_CONSECUTIVE_FAILURES) {
            const notice = nls.localize(
                'qaap/prWatch/noticeError',
                'Stopped watching pull request #{0}: {1}',
                String(watch.number),
                reason,
            );
            this.store.recordPullRequestWatch(conversationId, {
                ...watch,
                state: 'stopped',
                stopReason: 'error',
                pendingEvents: undefined,
                lastError: reason,
                consecutiveFailures: failures,
            }, { traceNote: notice, traceNotice: true });
            return;
        }
        this.store.recordPullRequestWatch(conversationId, {
            ...watch,
            lastError: reason,
            consecutiveFailures: failures,
        });
    }

    protected isQuiescent(conv: QaapAgentConversation): boolean {
        if (this.taskPullRequests) {
            return this.taskPullRequests.isQuiescent(conv);
        }
        if (conv.status !== 'idle' || (conv.pendingUserMessages?.length ?? 0) > 0 || isGoalLoopActive(conv)) {
            return false;
        }
        if (conv.interactionModeId === 'plan' || conv.interactionModeId === 'ask') {
            return false;
        }
        return this.store.getActiveTaskIdsForConversation(conv.id).length === 0;
    }

    /** The task pull request has no sync waiting or running (autofix wakes only on a branch that is up to date). */
    protected isSettled(conv: QaapAgentConversation): boolean {
        return this.taskPullRequests?.isSettled(conv.id) ?? true;
    }

    protected resolveToken(conv: QaapAgentConversationHead): string | undefined {
        return this.taskPullRequests?.resolveOwnerToken(conv.ownerLogin);
    }

    protected async resolveTarget(
        conv: QaapAgentConversation,
        input: QaapStartPullRequestWatchBody,
    ): Promise<{ readonly owner: string; readonly repo: string; readonly number: number }> {
        let owner = input.owner?.trim() || undefined;
        let repo = input.repo?.trim() || undefined;
        let number = typeof input.number === 'number' && Number.isInteger(input.number) && input.number > 0
            ? input.number
            : undefined;

        if (input.url?.trim()) {
            const parsed = parsePullRequestWatchTarget(input.url);
            if (!parsed || !parsed.owner || !parsed.repo) {
                throw new QaapPullRequestWatchError(400, 'Invalid GitHub pull request URL.');
            }
            owner = parsed.owner;
            repo = parsed.repo;
            number = parsed.number;
        }

        if (!number) {
            number = conv.linkedPullRequest?.number ?? conv.taskPullRequest?.number;
        }
        if (!number) {
            throw new QaapPullRequestWatchError(400, 'A pull request number is required when the conversation has no linked pull request.');
        }

        if (!owner || !repo) {
            if (conv.linkedPullRequest?.owner && conv.linkedPullRequest?.repo) {
                owner = conv.linkedPullRequest.owner;
                repo = conv.linkedPullRequest.repo;
            } else if (conv.taskPullRequest?.owner && conv.taskPullRequest?.repo) {
                owner = conv.taskPullRequest.owner;
                repo = conv.taskPullRequest.repo;
            } else {
                const resolved = await this.resolveRepository(conv);
                owner = resolved?.owner;
                repo = resolved?.repo;
            }
        }
        if (!owner || !repo) {
            throw new QaapPullRequestWatchError(400, 'Could not determine the GitHub repository for this conversation.');
        }
        return { owner, repo, number };
    }

    /**
     * Keeps `linkedPullRequest.draft` (what the pill and "Needs you" read) in step with GitHub when the linked pull request is the
     * one being watched. Writes nothing when the state is already the same, so an unchanged poll does not touch the conversation.
     */
    protected syncLinkedDraft(conv: QaapAgentConversation, watch: QaapPullRequestWatch, draft: boolean): void {
        const linked = conv.linkedPullRequest;
        if (!linked || linked.number !== watch.number || linked.owner.toLowerCase() !== watch.owner.toLowerCase()
            || linked.repo.toLowerCase() !== watch.repo.toLowerCase() || (linked.draft ?? false) === draft) {
            return;
        }
        this.store.update(conv.id, { linkedPullRequest: { ...linked, draft } });
    }

    protected async resolveRepository(conv: QaapAgentConversation): Promise<{ readonly owner: string; readonly repo: string } | undefined> {
        if (this.taskPullRequests) {
            return this.taskPullRequests.resolveRepository(conv);
        }
        if (!this.projectResolver) {
            return undefined;
        }
        return this.projectResolver.resolve(conv.ownerLogin, conv.cwd, async (cwd, args) => {
            const result = await this.store.mutatingGit(cwd, args);
            if (result.status !== 0) {
                throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
            }
            return result.stdout;
        });
    }
}
