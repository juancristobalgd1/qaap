// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { nls } from '@theia/core/lib/common/nls';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isTaskPullRequestFinished, type QaapTaskPullRequest, type QaapTaskPullRequestDivergence } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import {
    addGithubIssueLabels,
    createGithubPullRequest,
    fetchGithubPullRequestRecord,
    fetchGithubRepository,
    GithubApiError,
    removeGithubIssueLabel,
    setGithubPullRequestDraft,
    updateGithubPullRequest,
    type QaapGithubPullRequestRecord,
} from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapHostedGitPush } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-push';
import { QaapHostedGitFetch } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-fetch';
import { QaapGithubOwnerTokenCache } from '@theia/qaap-shared-core/lib/node/qaap-github-owner-token-cache';
import { QaapGithubMcpCredentialResolver } from '@theia/qaap-shared-core/lib/node/qaap-github-mcp-credential-resolver';
import { QAAP_TENANT_BACKEND_MODE_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_SKIP_AUTH_USER_LOGIN, resolveQaapReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapHostedProjectResolver } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import {
    latestConversationTurnHasError,
    type QaapAgentConversation,
    type QaapAgentConversationEvent,
    type QaapAgentMessage,
    type QaapAgentTurnVerdict,
    type QaapConversationCheckpoint,
} from '../common/qaap-agent-conversation';
import { isGoalLoopActive } from '../common/qaap-agent-goal-loop';
import { deriveConversationTitle } from '../common/qaap-conversation-title';
import {
    buildTaskPullRequestCommitMessage,
    buildTaskPullRequestEvidenceSection,
    buildTaskPullRequestTitle,
    isTaskPullRequestRed,
    mergeTaskPullRequestBody,
    QAAP_TASK_PR_ATTENTION_LABEL,
    type QaapTaskPullRequestBodyInput,
    type QaapTaskPullRequestScreenshot,
} from '../common/qaap-task-pull-request-body';
import { isQaapConversationHandoffWritableHere } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { resolveQaapHandoffSide } from './qaap-handoff-conversation-guard';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { isTaskPullRequestEnvEnabled } from './qaap-task-pull-request-flow';
import { VISUAL_EVIDENCE_DIR } from './qaap-agent-conversation-store-constants';
import { runGitAsync, type QaapGitRunResult } from './qaap-agent-conversation-store-git';
import type { QaapTaskPullRequestRecordOptions } from './qaap-agent-conversation-store-task-pr';
import { QaapTaskPullRequestConsentStore } from './qaap-task-pull-request-consent-store';
import { QaapPullRequestBaseMerger } from './qaap-pull-request-base-merger';
import { QaapGitTreeMerger } from './qaap-git-tree-merger';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';
import { qaapGitCommitIdentityArgs, resolveQaapGitCommitIdentity } from './qaap-git-commit-identity';
import { listQaapAgentRunChecks } from '@theia/qaap-shared-core/lib/common/qaap-agent-run-checks';
import { stripQaapControlMarkersForDisplay } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-content';
import { findQaapPullRequestProposal, type QaapPullRequestProposal } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-proposal';
import { conversationHeads } from './qaap-tracked-conversation-map';
import { isQaapGitDraftPullRequest } from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import { describePullRequestAutofixStop, isPullRequestAutofixEnabled } from '../common/qaap-pull-request-autofix';

/** Default quiet period before a settled conversation is turned into (or pushed to) its pull request. */
export const QAAP_TASK_PR_DEFAULT_DEBOUNCE_MS = 10_000;
/** Screenshots published per pull request (the newest ones). */
const MAX_SCREENSHOTS = 6;
const EVIDENCE_ID = /visual-verifications\/([a-f\d-]{36})(?!\.webm)/gi;
/**
 * How often a `needs-sign-in` task pull request is re-checked for a usable token. The GitHub session store has no
 * change event, so this poll is what notices a sign-in; without a token it costs no GitHub call.
 */
export const QAAP_TASK_PR_SIGN_IN_RETRY_MS = 5 * 60_000;

/** Where a task branch goes: a GitHub project (hosted push) or, in the local e2e mode only, a bare remote. */
export interface QaapTaskPullRequestDestination {
    readonly owner: string;
    readonly repo: string;
    /** Real objects directory of the project clone (hosted push reads it as an alternate). */
    readonly objectsDirectory?: string;
    /** Local bare repository path; only ever set in {@link QaapTaskPullRequestService.isTestMode}. */
    readonly localRemote?: string;
}

/** The GitHub REST calls the service makes; replaced wholesale by specs. */
export interface QaapTaskPullRequestGithub {
    createPull(
        token: string,
        input: { owner: string; repo: string; title: string; head: string; base: string; body: string; draft: boolean },
    ): Promise<QaapGithubPullRequestRecord>;
    getPull(token: string, owner: string, repo: string, pullNumber: number): Promise<QaapGithubPullRequestRecord>;
    updatePull(token: string, input: { owner: string; repo: string; number: number; title: string; body: string }): Promise<QaapGithubPullRequestRecord>;
    addLabel(token: string, owner: string, repo: string, pullNumber: number, label: string): Promise<void>;
    removeLabel(token: string, owner: string, repo: string, pullNumber: number, label: string): Promise<void>;
    setDraft(token: string, nodeId: string, draft: boolean): Promise<void>;
    isPrivate(token: string, owner: string, repo: string): Promise<boolean>;
}

const DEFAULT_GITHUB: QaapTaskPullRequestGithub = {
    createPull: (token, input) => createGithubPullRequest(token, input),
    getPull: (token, owner, repo, pullNumber) => fetchGithubPullRequestRecord(token, owner, repo, pullNumber),
    updatePull: (token, input) => updateGithubPullRequest(token, input),
    addLabel: (token, owner, repo, pullNumber, label) => addGithubIssueLabels(token, owner, repo, pullNumber, [label]),
    removeLabel: (token, owner, repo, pullNumber, label) => removeGithubIssueLabel(token, owner, repo, pullNumber, label),
    setDraft: (token, nodeId, draft) => setGithubPullRequestDraft(token, nodeId, draft),
    isPrivate: async (token, owner, repo) => (await fetchGithubRepository(token, owner, repo)).private,
};

/** Where the files of a conflict wait for the agent, relative to the top of the repository. Under `.qaap/`, which no pull request gets. */
export function baseMergeDirectory(pullNumber: number): string {
    return `.qaap/merge/${pullNumber}`;
}

/** What {@link QaapTaskPullRequestService.prepareBaseMerge} left to do. */
export type QaapPullRequestBaseMergePreparation =
    | { readonly kind: 'pushed' }
    | { readonly kind: 'unsupported'; readonly files: readonly string[]; readonly tooMany?: boolean }
    | { readonly kind: 'agent'; readonly directory: string; readonly files: readonly string[]; readonly baseSha: string; readonly headSha: string };

/** `foreign`: someone else pushed to the branch meanwhile. `kept`: files of the workspace that keep their own text. */
export type QaapPullRequestBaseMergeOutcome =
    | { readonly kind: 'pushed'; readonly kept: readonly string[] }
    | { readonly kind: 'unresolved' | 'stale' | 'foreign' };

interface QaapBaseMergeContext {
    readonly conv: QaapAgentConversation;
    readonly pr: QaapTaskPullRequest & { readonly number: number; readonly headSha: string };
    readonly destination: QaapTaskPullRequestDestination;
    readonly token: string;
}

/** Qaap's own per-project files (preview config, evidence, local state) under `.qaap/`: never a PR-worthy change. */
export function isQaapOwnProjectFile(file: string): boolean {
    return file === '.qaap' || file.startsWith('.qaap/');
}

/** One user turn with the checkpoints that bracket it. */
interface QaapTaskTurn {
    readonly userMessage: QaapAgentMessage;
    /** Position among the conversation's user messages. */
    readonly index: number;
    readonly pre: QaapConversationCheckpoint;
    readonly post: QaapConversationCheckpoint;
}

/**
 * Turns finished chat tasks into GitHub pull requests with evidence (roadmap H3.1/H3.2, see
 * `doc/qaap-task-to-pr.md`). When a conversation has been quiet (idle, nothing queued, no goal loop,
 * no run) for {@link QAAP_TASK_PR_DEFAULT_DEBOUNCE_MS}, its new turns are replayed from their pre/post
 * checkpoints onto `qaap/task/<conversationId>` with `git merge-tree` — so dirty files that predate a
 * turn and other threads never reach the PR — pushed with the owner's token (never the agent's), and
 * one PR per conversation is opened or updated. The PR body carries the summary, diffstat, checks,
 * reviewer verdict and screenshots between `<!-- qaap:evidence -->` markers; a red turn makes it a
 * labelled draft and the conversation lands in "Needs you".
 *
 * `QAAP_TASK_PR=0|off|false` disables it. Without a token, a GitHub project checkout or a change it
 * does nothing; failures are recorded on the conversation, never swallowed.
 */
/** See {@link QaapTaskPullRequestService.onDidSync}. */
export interface QaapTaskPullRequestSyncOutcome {
    readonly conversationId: string;
    readonly outcome: 'no-changes' | 'not-github';
    /** The turn this outcome is about. */
    readonly lastUserMessageId?: string;
}

@injectable()
export class QaapTaskPullRequestService implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapGithubSessionStore) @optional()
    protected readonly sessions: QaapGithubSessionStore | undefined;

    @inject(QaapHostedGitPush) @optional()
    protected readonly hostedPush: QaapHostedGitPush | undefined;

    @inject(QaapHostedProjectResolver) @optional()
    protected readonly projectResolver: QaapHostedProjectResolver | undefined;

    /** Sealed fetch: brings a foreign push to the task branch into the project's objects. */
    @inject(QaapHostedGitFetch) @optional()
    protected readonly hostedFetch: QaapHostedGitFetch | undefined;

    /** The owner's token from verified tenant assertions (per-tenant backends have no session store). */
    @inject(QaapGithubOwnerTokenCache) @optional()
    protected readonly ownerTokens: QaapGithubOwnerTokenCache | undefined;

    @inject(QaapTaskPullRequestConsentStore) @optional()
    protected readonly consents: QaapTaskPullRequestConsentStore | undefined;

    /** The desktop `gh` / `GH_TOKEN` credential, used for skip-auth owners when no session token exists. */
    @inject(QaapGithubMcpCredentialResolver) @optional()
    protected readonly desktopCredentials: QaapGithubMcpCredentialResolver | undefined;

    /** The user's Git preferences: the pull request mode, the autofix default and the commit author. */
    @inject(QaapGitPreferencesStore) @optional()
    protected readonly gitPreferences: QaapGitPreferencesStore | undefined;

    /** The desktop credential resolved by {@link prepareOwnerToken}; only ever returned for a skip-auth owner. */
    protected desktopOwnerToken: string | undefined;

    protected github: QaapTaskPullRequestGithub = DEFAULT_GITHUB;

    protected readonly onDidSyncEmitter = new Emitter<QaapTaskPullRequestSyncOutcome>();
    /**
     * A quiescent conversation was looked at and nothing will be pushed for its latest turn (no change, or
     * not a GitHub clone). Opened PRs and blocked states show up on the conversation itself.
     */
    readonly onDidSync: Event<QaapTaskPullRequestSyncOutcome> = this.onDidSyncEmitter.event;

    protected readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
    protected readonly chains = new Map<string, Promise<void>>();
    protected readonly skipLogged = new Set<string>();

    @postConstruct()
    protected init(): void {
        if (!this.isEnabled()) {
            return;
        }
        this.store.onDidChange(event => this.onConversationEvent(event));
    }

    protected signInRetryTimer: ReturnType<typeof setInterval> | undefined;

    /** Bound as a contribution only so it is instantiated (and subscribed) at startup. */
    initialize(): void {
        // The store subscription happens in init().
    }

    /** Starts the periodic {@link retryNeedsSignIn} poll (unref'd: it never keeps the process alive). */
    onStart(): void {
        if (!this.isEnabled() || this.signInRetryTimer) {
            return;
        }
        this.signInRetryTimer = setInterval(() => {
            void this.retryNeedsSignIn().catch(error => console.warn('[qaap-task-pr] sign-in retry failed:', error));
        }, QAAP_TASK_PR_SIGN_IN_RETRY_MS);
        this.signInRetryTimer.unref?.();
    }

    onStop(): void {
        if (this.signInRetryTimer) {
            clearInterval(this.signInRetryTimer);
            this.signInRetryTimer = undefined;
        }
    }

    /**
     * Re-syncs every `needs-sign-in` task pull request whose owner now has a usable token (a desktop credential or a
     * sign-in). An owner without a token is left alone: no sync is scheduled and no GitHub request is made.
     */
    async retryNeedsSignIn(): Promise<void> {
        const waiting = [...conversationHeads(this.store.conversations)].filter(conv => !conv.archived
            && conv.taskPullRequestEnabled !== false && conv.taskPullRequest?.state === 'needs-sign-in');
        const preparedOwners = new Set<string>();
        for (const conv of waiting) {
            const owner = this.ownerLogin(conv).toLowerCase();
            if (!preparedOwners.has(owner)) {
                preparedOwners.add(owner);
                await this.prepareOwnerToken(conv.ownerLogin);
            }
            if (this.resolveOwnerToken(conv.ownerLogin)) {
                this.schedule(conv.id);
            }
        }
    }

    /**
     * The pull request watch saw the task's own pull request merged or closed on GitHub: records that state once, so
     * a later turn starts a new branch instead of pushing to it. Other pull requests are left alone.
     */
    recordFinishedPullRequest(
        conversationId: string, pull: { readonly owner: string; readonly repo: string; readonly number: number }, outcome: 'merged' | 'closed',
    ): void {
        const current = this.store.get(conversationId)?.taskPullRequest;
        if (!current || isTaskPullRequestFinished(current) || current.number !== pull.number
            || current.owner.toLowerCase() !== pull.owner.toLowerCase() || current.repo.toLowerCase() !== pull.repo.toLowerCase()) {
            return;
        }
        this.record(conversationId, { ...current, state: outcome, lastError: undefined, updatedAt: Date.now() }, {});
    }

    /** `QAAP_TASK_PR` is on unless set to `0`, `off`, `false` or `no`. */
    isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
        return isTaskPullRequestEnvEnabled(env);
    }

    /**
     * Local e2e only: skip-auth, `QAAP_CLOUD_MODE=local`, not hosted, not production, and an explicit
     * `QAAP_TASK_PR_TEST_TOKEN`. Then the token comes from that variable and the branch may go to a local
     * bare `origin`. A hosted deployment can never reach this path.
     */
    isTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
        const skipAuth = env.QAAP_SKIP_AUTH === 'true' || env.QAAP_SKIP_AUTH === '1';
        return skipAuth
            && env.QAAP_CLOUD_MODE?.trim().toLowerCase() === 'local'
            && env.NODE_ENV !== 'production'
            && !isQaapHostedEnvironment(env)
            && !!env.QAAP_TASK_PR_TEST_TOKEN?.trim();
    }

    protected debounceMs(): number {
        const configured = Number.parseInt(process.env.QAAP_TASK_PR_DEBOUNCE_MS?.trim() ?? '', 10);
        return Number.isInteger(configured) && configured >= 0 ? configured : QAAP_TASK_PR_DEFAULT_DEBOUNCE_MS;
    }

    protected onConversationEvent(event: QaapAgentConversationEvent): void {
        if (event.type === 'deleted') {
            this.clearTimer(event.conversationId);
            return;
        }
        if (event.type === 'updated' || event.type === 'created') {
            this.schedule(event.conversation.id);
        }
    }

    /** (Re)starts the quiet-period timer of `conversationId`. */
    schedule(conversationId: string): void {
        this.clearTimer(conversationId);
        const timer = setTimeout(() => {
            this.timers.delete(conversationId);
            void this.sync(conversationId);
        }, this.debounceMs());
        timer.unref?.();
        this.timers.set(conversationId, timer);
    }

    protected clearTimer(conversationId: string): void {
        const timer = this.timers.get(conversationId);
        if (timer) {
            clearTimeout(timer);
            this.timers.delete(conversationId);
        }
    }

    /** Serialized per conversation; resolves once this sync (and the ones before it) finished. */
    sync(conversationId: string): Promise<void> {
        const previous = this.chains.get(conversationId) ?? Promise.resolve();
        const next = previous.then(() => this.syncNow(conversationId)).catch(error => {
            console.warn('[qaap-task-pr] sync failed unexpectedly:', error);
        });
        this.chains.set(conversationId, next);
        void next.finally(() => {
            if (this.chains.get(conversationId) === next) {
                this.chains.delete(conversationId);
            }
        });
        return next;
    }

    /**
     * Idle, nothing queued, no goal loop, no run, and not a read-only thread: plan / ask modes never
     * produce a PR (exploratory read-only turns are skipped turn by turn, see {@link collectNewTurns}).
     */
    isQuiescent(conv: QaapAgentConversation): boolean {
        if (conv.status !== 'idle' || (conv.pendingUserMessages?.length ?? 0) > 0 || isGoalLoopActive(conv)) {
            return false;
        }
        if (conv.interactionModeId === 'plan' || conv.interactionModeId === 'ask') {
            return false;
        }
        return this.store.getActiveTaskIdsForConversation(conv.id).length === 0;
    }

    /**
     * The composer grants consent for one task. Only the repository menu grants ongoing access.
     * "Not now" turns "Create PR when done" off for this conversation.
     */
    async respondToConsent(conversationId: string, allow: boolean, taskRepository?: string): Promise<QaapAgentConversation | undefined> {
        const conv = this.store.get(conversationId);
        if (!conv) {
            return undefined;
        }
        if (taskRepository !== undefined && (conv.taskPullRequest?.state !== 'awaiting-consent' || this.alreadyPublished(conv)
            || taskRepository !== `${conv.taskPullRequest.owner}/${conv.taskPullRequest.repo}` || conv.taskPullRequestEnabled === false)) {
            throw new Error(nls.localize('qaap/taskPullRequest/staleConsent', 'The pull request proposal has changed. Refresh the task and try again.'));
        }
        if (!allow) {
            return this.store.update(conversationId, { taskPullRequestEnabled: false });
        }
        const project = conv.taskPullRequest ?? await this.resolveDestination(conv);
        if (!project || !this.consents) {
            throw new Error(nls.localize('qaap/taskPullRequest/consentNoRepository', 'This task is not in a GitHub repository Qaap can open pull requests on.'));
        }
        if (taskRepository !== undefined) {
            this.consents.allowTask(this.ownerLogin(conv), project.owner, project.repo, conversationId);
        } else {
            this.consents.allow(this.ownerLogin(conv), project.owner, project.repo);
        }
        const enabled = conv.taskPullRequestEnabled === false ? this.store.update(conversationId, { taskPullRequestEnabled: true }) : conv;
        void this.sync(conversationId);
        return enabled;
    }

    protected ownerLogin(conv: Pick<QaapAgentConversation, 'ownerLogin'>): string {
        return conv.ownerLogin?.trim() || QAAP_SKIP_AUTH_USER_LOGIN;
    }

    /** A manual or harness publication can beat the quiet-period timer. Never create a competing task PR. */
    protected alreadyPublished(conv: QaapAgentConversation): boolean {
        return !conv.taskPullRequest?.number && !!conv.linkedPullRequest?.number && conv.linkedPullRequest.state === 'open';
    }

    /**
     * GitHub's view of the conversation's open task pull request, read before anything is written to it. The PR watch
     * sees a merge only on its own poll (autofix only, minutes apart), so the local state can still say "open".
     * `unknown`: it cannot be read now (no token, a transient failure); `undefined`: there is no open task PR to read.
     */
    protected async observeTaskPullRequest(conv: QaapAgentConversation): Promise<'open' | 'merged' | 'closed' | 'unknown' | undefined> {
        const pr = conv.taskPullRequest;
        if (!pr?.number || isTaskPullRequestFinished(pr)) {
            return undefined;
        }
        const pullNumber = pr.number;
        await this.prepareOwnerToken(conv.ownerLogin);
        const token = this.resolveToken(conv);
        if (!token) {
            return 'unknown';
        }
        try {
            const pull = await this.withRetry(() => this.github.getPull(token, pr.owner, pr.repo, pullNumber));
            return pull.merged ? 'merged' : pull.state === 'closed' ? 'closed' : 'open';
        } catch {
            return 'unknown';
        }
    }

    protected async syncNow(conversationId: string): Promise<void> {
        const conv = this.store.get(conversationId);
        if (!conv || conv.archived || conv.taskPullRequestEnabled === false || this.alreadyPublished(conv) || !this.isQuiescent(conv)) {
            return;
        }
        // Only the side that holds the conversation opens its pull request: a copy that moved away must not open a second one.
        if (!isQaapConversationHandoffWritableHere(conv.handoff, resolveQaapHandoffSide())) {
            return;
        }
        const state = conv.taskPullRequest;
        // A merged or closed pull request is finished: its branch is never rebuilt or pushed to again (see below).
        const finished = isTaskPullRequestFinished(state);
        const restoreAt = this.latestRestoreAt(conv);
        const userIds = new Set(conv.messages.filter(message => message.role === 'user').map(message => message.id));
        const rebuild = !finished && !!state?.headSha && ((!!state.lastUserMessageId && !userIds.has(state.lastUserMessageId))
            || restoreAt > (state.restoreSeenAt ?? 0));
        const turns = this.collectNewTurns(conv, rebuild ? undefined : state?.lastUserMessageId);
        if (finished && turns.length === 0) {
            return;
        }
        const evidenceIds = this.collectEvidenceIds(conv);
        const bodyInputBase = this.bodyInput(conv, this.latestVerdict(conv));
        const wantsRed = isTaskPullRequestRed(bodyInputBase);
        const isRed = state?.state === 'draft-needs-attention';
        const evidenceChanged = evidenceIds.join(',') !== (state?.evidenceIds ?? []).join(',');
        if (!rebuild && turns.length === 0 && !state) {
            this.fireOutcome(conv, 'no-changes');
            return;
        }
        if (!rebuild && turns.length === 0 && (!state || (state.number && state.state !== 'awaiting-consent' && state.state !== 'needs-sign-in'
            && !state.lastError && wantsRed === isRed && !evidenceChanged))) {
            return;
        }
        // Before any write to the pull request: GitHub is the authority. A pull request it reports merged or closed is recorded
        // as finished (no transcript note), and the sync starts again through the new-branch path. A pull request that cannot
        // be read now is not labelled or given a draft state in this sync (see upsertPullRequest).
        const observed = await this.observeTaskPullRequest(conv);
        if (observed === 'merged' || observed === 'closed') {
            const pr = conv.taskPullRequest!;
            this.recordFinishedPullRequest(conversationId, { owner: pr.owner, repo: pr.repo, number: pr.number! }, observed);
            return this.syncNow(conversationId);
        }
        const destination = await this.resolveDestination(conv);
        if (!destination) {
            this.logSkipOnce(conversationId, 'the checkout is not a GitHub project clone');
            this.fireOutcome(conv, 'not-github');
            return;
        }
        const freshBranch = `qaap/task/${conversationId}`;
        let current: QaapTaskPullRequest = state ?? {
            owner: destination.owner,
            repo: destination.repo,
            branch: freshBranch,
            state: 'open',
            updatedAt: Date.now(),
        };
        if (finished && state) {
            // The finished pull request stays as it is. The task continues on the next free branch, cut from the base
            // with only the turns after the ones it carried; the divergence record makes the body say it supersedes it.
            current = {
                owner: state.owner,
                repo: state.repo,
                branch: this.nextBranch(state.branch, freshBranch),
                state: 'open',
                lastUserMessageId: state.lastUserMessageId,
                // Own commits that went to the finished one are not offered to this one.
                ...(state.ownCommits ? { ownCommits: state.ownCommits } : {}),
                ...(state.baseBranch ? { baseBranch: state.baseBranch } : {}),
                updatedAt: Date.now(),
                ...(state.repoPrivate !== undefined ? { repoPrivate: state.repoPrivate } : {}),
                divergence: {
                    at: Date.now(),
                    remoteSha: state.headSha ?? state.baseSha ?? '',
                    resolution: 'new-branch',
                    previousBranch: state.branch,
                    ...(state.number ? { previousNumber: state.number } : {}),
                    previousState: state.state === 'merged' ? 'merged' : 'closed',
                },
            };
        }
        if (!current.headSha && !(await this.hasChange(conv.cwd, turns))) {
            this.fireOutcome(conv, 'no-changes');
            return;
        }
        if (!current.headSha && !this.isConsentGiven(conv, destination)) {
            if (!this.latestTurnSucceeded(conv, wantsRed)) {
                // A failed, blocked or red turn is not a finished change to propose: the consent question waits for a
                // turn that succeeded (the failure itself is already on the transcript).
                return;
            }
            const repository = `${destination.owner}/${destination.repo}`;
            this.recordBlocked(conversationId, state, { ...current, state: 'awaiting-consent', lastError: undefined },
                nls.localize('qaap/taskPullRequest/askTaskPr', 'Create a pull request for this task on {0}?', repository), true);
            return;
        }
        await this.prepareOwnerToken(conv.ownerLogin);
        const token = this.resolveToken(conv);
        if (!token) {
            this.recordBlocked(conversationId, state, { ...current, state: 'needs-sign-in', lastError: this.signInMessage() },
                this.signInMessage());
            return;
        }
        if (current.state === 'awaiting-consent' || current.state === 'needs-sign-in') {
            current = { ...current, state: 'open', lastError: current.state === 'needs-sign-in' ? undefined : current.lastError };
        }
        /** The turns built in this run have not reached the remote branch yet. */
        let unpushedTurns = false;
        try {
            // What was undone is newer than the last merge of the base: that merge, and what it had, stay.
            const keptMerge = rebuild && state && this.isBaseMergeKept(conv, state) ? state.baseMerge : undefined;
            let startTip: string | undefined = rebuild ? keptMerge?.headSha ?? current.baseSha : undefined;
            // A branch opened after a merged or closed pull request is cut from the base's current remote head: the
            // checkout's own origin ref can be behind what was merged since (the merged change is already in the base).
            const freshBase = state && isTaskPullRequestFinished(state) && !!current.divergence?.previousState && !current.headSha
                ? await this.currentBaseHead(conv, destination, token, state).catch(() => undefined)
                : undefined;
            if (freshBase) {
                current = { ...current, baseBranch: freshBase.baseBranch, baseSha: freshBase.baseSha };
                startTip = freshBase.baseSha;
            }
            if (rebuild && !startTip) {
                // No recorded base: start over from the remote default branch.
                current = { ...current, headSha: undefined };
            }
            let force = rebuild;
            let supersedes: number | undefined;
            let builtOnForeignPush = false;
            let replay = turns;
            if (current.headSha && !rebuild) {
                const divergence = await this.reconcileRemoteHead(conv, current, destination, token);
                if (divergence?.resolution === 'built-on-remote') {
                    startTip = divergence.remoteSha;
                    builtOnForeignPush = true;
                } else if (divergence?.resolution === 'new-branch') {
                    supersedes = current.number;
                    current = {
                        ...current, branch: this.nextBranch(current.branch, freshBranch), number: undefined, url: undefined, nodeId: undefined, authorLogin: undefined,
                        headSha: undefined, lastUserMessageId: undefined, baseMerge: undefined, ownCommits: undefined,
                    };
                    replay = this.collectNewTurns(conv, undefined);
                    startTip = current.baseSha;
                    force = true;
                }
                if (divergence) {
                    current = { ...current, divergence };
                }
            }
            if (rebuild) {
                replay = keptMerge ? this.collectNewTurns(conv, keptMerge.lastUserMessageId) : turns;
                current = { ...current, lastUserMessageId: keptMerge?.lastUserMessageId, baseMerge: keptMerge, ownCommits: keptMerge?.ownCommits, rebuiltAt: Date.now() };
            }
            let built = await this.buildBranchHead(conv, current, replay, startTip);
            let staleBaseNote: string | undefined;
            if (built?.conflict && freshBase && state) {
                // The turns do not apply cleanly to the fresh base: build them on the base the finished pull request was cut
                // from (the behaviour before the fresh base), and say so on the transcript.
                current = { ...current, baseBranch: state.baseBranch, baseSha: state.baseSha };
                built = await this.buildBranchHead(conv, current, replay, state.baseSha);
                staleBaseNote = nls.localize('qaap/taskPullRequest/staleBase',
                    'The change does not apply cleanly to the current {0}, so this pull request is based on the previous base.',
                    freshBase.baseBranch);
            }
            const conflictReason = built?.conflict ? nls.localize('qaap/taskPullRequest/traceConflict',
                'the latest turn conflicts with {0} ({1}) and was not pushed', current.branch, built.conflict) : undefined;
            if (conflictReason && state?.lastError === conflictReason) {
                return;
            }
            if (conflictReason && (!current.headSha || startTip !== undefined)) {
                this.record(conversationId, { ...current, state: 'draft-needs-attention', lastError: conflictReason, updatedAt: Date.now() }, {
                    traceNote: nls.localize('qaap/taskPullRequest/traceFailed', 'Task pull request was not updated: {0}', conflictReason),
                });
                return;
            }
            if (!built) {
                // Nothing reached the branch yet (every turn left the tree as it was).
                if (!current.number) {
                    this.fireOutcome(conv, 'no-changes');
                    return;
                }
            } else {
                current = { ...current, ...built.base, lastUserMessageId: built.lastUserMessageId };
                if (built.head !== current.headSha || force) {
                    unpushedTurns = true;
                    await this.withRetry(() => this.pushCommit(destination, token, built.head, `refs/heads/${current.branch}`, conv.cwd, force));
                    unpushedTurns = false;
                    current = { ...current, headSha: built.head };
                }
            }
            const conflict = built?.conflict;
            if (current.repoPrivate === undefined) {
                current = {
                    ...current,
                    repoPrivate: await this.withRetry(() => this.github.isPrivate(token, destination.owner, destination.repo)).catch(() => false),
                };
            }
            const screenshots = await this.publishScreenshots(conv, current, destination, token, evidenceIds);
            current = { ...current, ...screenshots.state };
            const bodyInput: QaapTaskPullRequestBodyInput = {
                ...bodyInputBase,
                title: this.pullRequestTitle(conv),
                publicRepository: !current.repoPrivate,
                diffstat: await this.diffstat(conv.cwd, current.baseMerge?.baseSha ?? current.baseSha, current.headSha),
                ...(conflict ? { conflict } : {}),
                screenshots: screenshots.links,
                ...(screenshots.omittedReason ? { screenshotsOmittedReason: screenshots.omittedReason } : {}),
                ...(current.rebuiltAt ? { rebuilt: true } : {}),
                ...(supersedes ? { supersedes } : current.divergence?.resolution === 'new-branch' && current.divergence.previousNumber
                    ? {
                        supersedes: current.divergence.previousNumber,
                        ...(current.divergence.previousState ? { supersededState: current.divergence.previousState } : {}),
                    } : {}),
                ...(builtOnForeignPush || current.divergence?.resolution === 'built-on-remote' ? { builtOnForeignPush: true } : {}),
                ...(this.closesIssue(conv, destination) ? { closesIssue: this.closesIssue(conv, destination) } : {}),
            };
            const red = isTaskPullRequestRed(bodyInput);
            const draft = isQaapGitDraftPullRequest(red, this.gitPreferences?.get(conv.ownerLogin).pullRequestMode);
            const upserted = await this.upsertPullRequest(conv, current, token, bodyInput, red, observed !== 'unknown', draft);
            current = upserted.pr;
            current = { ...current, state: red ? 'draft-needs-attention' : 'open', lastError: conflictReason, restoreSeenAt: restoreAt, updatedAt: Date.now() };
            this.record(conversationId, current, {
                ...(current.number ? {
                    linkedPullRequest: {
                        owner: current.owner,
                        repo: current.repo,
                        number: current.number,
                        branch: current.branch,
                        title: buildTaskPullRequestTitle(this.pullRequestTitle(conv), red),
                        state: 'open' as const,
                        // What GitHub has now, not what this sync asked for: a user's draft or ready choice may differ.
                        draft: upserted.draft,
                    },
                } : {}),
                ...(conflictReason ? { traceNote: nls.localize('qaap/taskPullRequest/traceFailed', 'Task pull request was not updated: {0}', conflictReason) } : {}),
                ...(staleBaseNote && !conflictReason ? { traceNote: staleBaseNote, traceNotice: true } : {}),
            });
        } catch (error) {
            if (unpushedTurns) {
                // The push failed: the turns of this run are still to propose. Keep the last pushed turn so the next
                // sync replays them, instead of finding "no new turns" and reporting the change as no change.
                current = { ...current, lastUserMessageId: state?.lastUserMessageId };
            }
            // A PR created in this run is already persisted (upsertPullRequest): keep its number when the failure came after it.
            // Only a live PR stored for this very branch is adopted: a finished predecessor's number belongs to another branch.
            const created = this.store.get(conversationId)?.taskPullRequest;
            const createdHere = created?.number !== undefined && created.branch === current.branch && !isTaskPullRequestFinished(created);
            const keepCreated = createdHere && current.number === undefined
                ? {
                    number: created.number,
                    url: created.url,
                    ...(created.nodeId ? { nodeId: created.nodeId } : {}),
                    ...(created.authorLogin ? { authorLogin: created.authorLogin } : {}),
                }
                : {};
            // A rejected credential (REST 401 or a git push refused for its login) asks for a sign-in; a 403 keeps its own message.
            if (this.isRejectedCredential(error)) {
                this.forgetOwnerToken(conv.ownerLogin, token);
                this.recordBlocked(conversationId, state, { ...current, ...keepCreated, state: 'needs-sign-in', lastError: this.signInMessage() }, this.signInMessage());
                return;
            }
            const reason = this.describeError(error);
            if (state?.lastError === reason) {
                return;
            }
            this.record(conversationId, { ...current, ...keepCreated, lastError: reason, updatedAt: Date.now() }, {
                traceNote: nls.localize('qaap/taskPullRequest/traceFailed', 'Task pull request was not updated: {0}', reason),
            });
        }
    }

    protected fireOutcome(conv: QaapAgentConversation, outcome: QaapTaskPullRequestSyncOutcome['outcome']): void {
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user');
        this.onDidSyncEmitter.fire({ conversationId: conv.id, outcome, ...(lastUser ? { lastUserMessageId: lastUser.id } : {}) });
    }

    protected signInMessage(): string {
        return nls.localize('qaap/taskPullRequest/noToken', 'no GitHub token: sign in again');
    }

    /**
     * A credential GitHub rejected: a REST 401, or a git push that answered "Invalid username or token", "Authentication failed",
     * "could not read Username" or HTTP 401 (the hosted push throws git's stderr). A 403 is not one: the user is signed in but
     * may not write, and signing in again would not help.
     */
    protected isRejectedCredential(error: unknown): boolean {
        if (error instanceof GithubApiError) {
            return error.status === 401;
        }
        const message = error instanceof Error ? error.message : String(error);
        return /Invalid username or token|Authentication failed|could not read Username|returned error: 401|HTTP 401/i.test(message);
    }

    /** Records a state that blocks the push (consent, sign-in) once; the same state again writes nothing. */
    protected recordBlocked(
        conversationId: string, previous: QaapTaskPullRequest | undefined, next: Omit<QaapTaskPullRequest, 'updatedAt'>, traceNote: string, traceNotice = false,
    ): void {
        if (previous?.state === next.state && previous.lastError === next.lastError) {
            return;
        }
        this.record(conversationId, { ...next, updatedAt: Date.now() }, { traceNote, ...(traceNotice ? { traceNotice } : {}) });
    }

    protected isConsentGiven(conv: QaapAgentConversation, destination: QaapTaskPullRequestDestination): boolean {
        return !!this.consents?.isAllowed(this.ownerLogin(conv), destination.owner, destination.repo, conv.id);
    }

    /** True when at least one turn changed the tree (the work is "ready" for a PR). */
    /**
     * Whether any turn changed the project itself. Qaap's own `.qaap/` files (`.qaap/preview.json` written by the
     * preview, evidence, local state) are not a change worth a pull request: a turn that only touched them, e.g. a
     * failed turn that started the preview, must not open one nor ask to.
     */
    protected async hasChange(cwd: string, turns: readonly QaapTaskTurn[]): Promise<boolean> {
        for (const turn of turns) {
            if (await this.sameTree(cwd, turn.pre.commit, turn.post.commit)) {
                continue;
            }
            const changed = await this.git(cwd, ['diff-tree', '-r', '--name-only', '--no-commit-id', '-z', turn.pre.commit, turn.post.commit]);
            if (changed.status !== 0) {
                // Unknown: the trees differ, so keep the previous behaviour.
                return true;
            }
            if (changed.stdout.split('\0').some(file => !!file && !isQaapOwnProjectFile(file))) {
                return true;
            }
        }
        return false;
    }

    /**
     * The newest turn finished cleanly: no error on the transcript, a `completed` verdict when one was recorded, and
     * nothing that would make the pull request red (failed checks or review, blocked).
     */
    protected latestTurnSucceeded(conv: QaapAgentConversation, red: boolean): boolean {
        if (red || latestConversationTurnHasError(conv.messages)) {
            return false;
        }
        const verdict = this.latestVerdict(conv);
        return !verdict || verdict.taskState === 'completed';
    }

    /** `qaap/task/<id>` → `qaap/task/<id>-2` → `-3`… */
    protected nextBranch(branch: string, freshBranch: string): string {
        const suffix = /-(\d+)$/.exec(branch.slice(freshBranch.length));
        return `${freshBranch}-${suffix ? Number(suffix[1]) + 1 : 2}`;
    }

    /**
     * Compares the remote head of the task branch with the last commit we pushed. When someone else
     * pushed, we fetch their commit and build on top of it; when it cannot be fetched we continue on a
     * new branch instead (never wedged). `undefined`: the remote is ours (or the branch is gone).
     */
    protected async reconcileRemoteHead(
        conv: QaapAgentConversation,
        state: QaapTaskPullRequest,
        destination: QaapTaskPullRequestDestination,
        token: string,
    ): Promise<QaapTaskPullRequestDivergence | undefined> {
        const ref = `refs/heads/${state.branch}`;
        const remoteSha = await this.withRetry(() => this.readRemoteHead(destination, token, ref, conv.cwd));
        if (!remoteSha || remoteSha === state.headSha) {
            return undefined;
        }
        const fetched = await this.fetchRemoteHead(conv, destination, token, ref, remoteSha, state).catch(() => false);
        if (fetched && state.headSha && await this.isAncestor(conv.cwd, state.headSha, remoteSha)) {
            return { at: Date.now(), remoteSha, resolution: 'built-on-remote' };
        }
        return { at: Date.now(), remoteSha, resolution: 'new-branch', previousBranch: state.branch, ...(state.number ? { previousNumber: state.number } : {}) };
    }

    protected async isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
        return (await this.git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).status === 0;
    }

    protected async readRemoteHead(destination: QaapTaskPullRequestDestination, token: string, ref: string, cwd: string): Promise<string | undefined> {
        if (destination.localRemote) {
            const listed = await this.git(cwd, ['ls-remote', destination.localRemote, ref]);
            if (listed.status !== 0) {
                throw new Error(`git ls-remote failed: ${listed.stderr.trim().slice(0, 300)}`);
            }
            return listed.stdout.split('\n').find(line => line.endsWith(`\t${ref}`))?.split('\t')[0]?.trim() || undefined;
        }
        if (!this.hostedPush) {
            throw new Error('hosted push is not available');
        }
        return this.hostedPush.remoteRef({ url: `https://github.com/${destination.owner}/${destination.repo}.git`, ref, token });
    }

    /**
     * Brings the foreign remote head into the project's objects (as `refs/qaap/task-pr-remote/<id>`):
     * a plain fetch from the e2e bare remote, or the sealed hosted fetch bundle the GitHub open flow uses
     * (the token never reaches tenant git). `true` when the commit is now available locally.
     */
    protected async fetchRemoteHead(
        conv: QaapAgentConversation,
        destination: QaapTaskPullRequestDestination,
        token: string,
        ref: string,
        remoteSha: string,
        state: QaapTaskPullRequest,
    ): Promise<boolean> {
        const localRef = `refs/qaap/task-pr-remote/${conv.id}`;
        if (destination.localRemote) {
            await this.git(conv.cwd, ['fetch', '--quiet', '--no-tags', destination.localRemote, `+${ref}:${localRef}`]);
        } else {
            const hostedFetch = this.hostedFetch;
            const objectsDirectory = destination.objectsDirectory;
            if (!hostedFetch || !objectsDirectory) {
                return false;
            }
            const clone = path.dirname(path.dirname(objectsDirectory));
            const reposRoot = resolveQaapReposRoot();
            const bundleFile = path.join(path.dirname(clone), `.qaap-task-pr-${randomUUID()}.bundle`);
            try {
                await this.withRetry(() => hostedFetch.fetchBundle({
                    url: `https://github.com/${destination.owner}/${destination.repo}.git`,
                    token,
                    bundleFile,
                    bundleRoot: reposRoot,
                    objectsDirectory,
                    haves: [state.headSha, state.baseSha, state.baseMerge?.baseSha].filter((sha): sha is string => !!sha),
                }));
                await this.git(conv.cwd, ['fetch', '--quiet', '--no-tags', bundleFile, `+${ref}:${localRef}`]);
            } finally {
                await hostedFetch.removeBundle(reposRoot, bundleFile).catch(() => undefined);
            }
        }
        return (await this.git(conv.cwd, ['cat-file', '-e', `${remoteSha}^{commit}`])).status === 0;
    }

    /** Capture time of the newest checkpoint restore (the undo snapshot carries `restoredFrom`). */
    protected latestRestoreAt(conv: QaapAgentConversation): number {
        return Math.max(0, ...(conv.checkpoints ?? []).filter(checkpoint => !!checkpoint.restoredFrom).map(checkpoint => checkpoint.capturedAt));
    }

    /** Whether everything the last merge of the base was made on is still there: nothing older than it was undone. */
    protected isBaseMergeKept(conv: QaapAgentConversation, { baseMerge }: QaapTaskPullRequest): boolean {
        const checkpoints = conv.checkpoints ?? [];
        return !!baseMerge?.lastUserMessageId && conv.messages.some(message => message.id === baseMerge.lastUserMessageId)
            && checkpoints.every(undo => !undo.restoredFrom || undo.capturedAt < baseMerge.at
                || checkpoints.some(target => target.commit === undo.restoredFrom && target.capturedAt >= baseMerge.at));
    }

    protected record(conversationId: string, taskPullRequest: QaapTaskPullRequest, options: QaapTaskPullRequestRecordOptions): void {
        this.store.recordTaskPullRequest(conversationId, taskPullRequest, options);
    }

    /**
     * Turns after `afterUserMessageId` that have both a pre-turn and a post-turn checkpoint. Turns a
     * later checkpoint restore undid, and read-only (exploratory) turns, are left out.
     */
    protected collectNewTurns(conv: QaapAgentConversation, afterUserMessageId: string | undefined): QaapTaskTurn[] {
        const users = conv.messages.filter(message => message.role === 'user');
        const startIndex = afterUserMessageId ? users.findIndex(message => message.id === afterUserMessageId) + 1 : 0;
        const checkpoints = conv.checkpoints ?? [];
        const latestPostByMessage = new Map<string, QaapConversationCheckpoint>();
        const latestPreByMessage = new Map<string, QaapConversationCheckpoint>();
        for (const checkpoint of checkpoints) {
            if (!checkpoint.commit) {
                continue;
            }
            if (checkpoint.kind === 'pre-turn') {
                latestPreByMessage.set(checkpoint.messageId, checkpoint);
            } else if (!checkpoint.restoredFrom) {
                latestPostByMessage.set(checkpoint.messageId, checkpoint);
            }
        }
        const all: QaapTaskTurn[] = [];
        let previousPost: QaapConversationCheckpoint | undefined;
        for (let index = 0; index < users.length; index++) {
            const user = users[index];
            const post = latestPostByMessage.get(user.id);
            const pre = latestPreByMessage.get(user.id) ?? previousPost;
            if (post && pre) {
                all.push({ userMessage: user, pre, post, index });
            } else if (post && index >= startIndex) {
                // Never drop a finished turn silently: without a pre-turn checkpoint (its snapshot missed the
                // budget) the turn cannot be replayed and no PR would ever be offered for it.
                this.logSkipOnce(conv.id, `turn ${user.id} has no pre-turn checkpoint`);
            }
            previousPost = post ?? previousPost;
        }
        const restores = checkpoints.filter(checkpoint => !!checkpoint.restoredFrom);
        return all.filter((turn, position) => turn.index >= startIndex
            && !turn.userMessage.turnVerdict?.readOnly
            && !restores.some(restore => this.undoneBy(turn, position, all, restore)));
    }

    /** A restore undid `turn` when it happened after the turn and went back to a state before it. */
    protected undoneBy(turn: QaapTaskTurn, position: number, all: readonly QaapTaskTurn[], restore: QaapConversationCheckpoint): boolean {
        if (turn.post.capturedAt >= restore.capturedAt) {
            return false;
        }
        const keptThrough = all.findIndex(candidate => candidate.post.commit === restore.restoredFrom);
        if (keptThrough >= 0) {
            return position > keptThrough;
        }
        const droppedFrom = all.findIndex(candidate => candidate.pre.commit === restore.restoredFrom);
        return droppedFrom >= 0 && position >= droppedFrom;
    }

    /**
     * Replays `turns` onto the branch tip (or the remote base branch the first time): for each turn,
     * a three-way tree merge (`merge-tree --merge-base=<pre> <tip> <post>`) keeps exactly what that turn changed. Returns
     * `undefined` when no turn changed anything and the branch does not exist yet.
     */
    protected async buildBranchHead(conv: QaapAgentConversation, state: QaapTaskPullRequest, turns: readonly QaapTaskTurn[], startTip?: string): Promise<{
        head: string;
        base: Pick<QaapTaskPullRequest, 'baseBranch' | 'baseSha'>;
        lastUserMessageId?: string;
        conflict?: string;
    } | undefined> {
        const cwd = conv.cwd;
        return this.store.runSerializedGit(cwd, async () => {
            let base: Pick<QaapTaskPullRequest, 'baseBranch' | 'baseSha'> = { baseBranch: state.baseBranch, baseSha: state.baseSha };
            let tip = startTip ?? state.headSha;
            if (!tip) {
                const resolved = await this.resolveBaseBranch(cwd);
                base = resolved;
                tip = resolved.baseSha;
            }
            let lastUserMessageId = state.lastUserMessageId;
            let conflict: string | undefined;
            for (const turn of turns) {
                // Qaap's own `.qaap/` files (`.qaap/preview.json`…) never reach the pull request: the branch keeps its own. Taken out
                // of both sides first, as an edit of one the branch does not have would be a conflict.
                const pre = await this.withoutQaapChanges(conv, tip, turn.pre.commit);
                const post = await this.withoutQaapChanges(conv, tip, turn.post.commit);
                if (await this.sameTree(cwd, pre, post)) {
                    lastUserMessageId = turn.userMessage.id;
                    continue;
                }
                const merged = await this.treeMerger.merge(cwd, pre, tip, post);
                if (merged.kind === 'conflict') {
                    conflict = this.conflictSummary(merged.conflicts);
                    break;
                }
                const tree = merged.tree;
                if (!(await this.sameTree(cwd, tip, tree))) {
                    const changed = await this.git(cwd, ['diff-tree', '-r', '--name-only', '--no-commit-id', tip, tree]);
                    const paths = changed.status === 0 ? changed.stdout.split('\n').map(line => line.trim()).filter(Boolean) : [];
                    tip = await this.commitTree(cwd, tree, tip, buildTaskPullRequestCommitMessage(conv.id, paths, this.userSetTitle(conv) ?? this.proposalOf(conv)?.title), conv.ownerLogin);
                }
                lastUserMessageId = turn.userMessage.id;
            }
            if (tip === base.baseSha && !state.headSha && startTip === undefined) {
                return conflict ? { head: tip, base, lastUserMessageId, conflict } : undefined;
            }
            await this.git(cwd, ['update-ref', `refs/qaap/task-pr/${conv.id}`, tip]);
            return { head: tip, base, lastUserMessageId, ...(conflict ? { conflict } : {}) };
        });
    }

    /**
     * The current remote head of the base branch `previous` was cut from, fetched into the project's objects. A checkout's
     * own `origin/<base>` is only as fresh as its last pull, so a branch cut from it can miss what was merged since.
     * `undefined` when the remote cannot be read or fetched (the caller then keeps the checkout's base).
     */
    protected async currentBaseHead(
        conv: QaapAgentConversation,
        destination: QaapTaskPullRequestDestination,
        token: string,
        previous: QaapTaskPullRequest,
    ): Promise<{ baseBranch: string; baseSha: string } | undefined> {
        const baseBranch = previous.baseBranch;
        if (!baseBranch) {
            return undefined;
        }
        const ref = `refs/heads/${baseBranch}`;
        const remoteSha = await this.withRetry(() => this.readRemoteHead(destination, token, ref, conv.cwd));
        if (!remoteSha || !(await this.fetchRemoteHead(conv, destination, token, ref, remoteSha, previous).catch(() => false))) {
            return undefined;
        }
        return { baseBranch, baseSha: remoteSha };
    }

    /** `origin/HEAD` (else `origin/main`, `origin/master`) as `{ baseBranch, baseSha }`. */
    protected async resolveBaseBranch(cwd: string): Promise<{ baseBranch: string; baseSha: string }> {
        const symbolic = await this.git(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
        const candidates = [
            ...(symbolic.status === 0 ? [symbolic.stdout.trim()] : []),
            'refs/remotes/origin/main',
            'refs/remotes/origin/master',
        ];
        for (const ref of candidates) {
            if (!ref.startsWith('refs/remotes/origin/')) {
                continue;
            }
            const sha = await this.git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
            if (sha.status === 0 && sha.stdout.trim()) {
                return { baseBranch: ref.slice('refs/remotes/origin/'.length), baseSha: sha.stdout.trim() };
            }
        }
        throw new Error(nls.localize('qaap/taskPullRequest/noBase', 'the checkout has no origin default branch to open the pull request against'));
    }

    /** `commit` with the `.qaap` of `tip`: itself, or a commit of that tree (`merge-tree` takes trees only since Git 2.45). */
    protected async withoutQaapChanges(conv: QaapAgentConversation, tip: string, commit: string): Promise<string> {
        const tree = await this.withQaapOwnFilesOf(conv.cwd, tip, commit);
        return tree === commit ? commit : this.commitTree(conv.cwd, tree, [], 'Qaap turn', conv.ownerLogin);
    }

    /**
     * `tree` with its top-level `.qaap` entry replaced by the one of `tip` (or dropped when `tip` has none), so a turn's
     * changes to Qaap's own files never reach the branch. Only the root tree is rewritten (`git mktree`); `tree` itself
     * is returned when the two `.qaap` entries already match.
     */
    protected async withQaapOwnFilesOf(cwd: string, tip: string, tree: string): Promise<string> {
        const entries = await this.git(cwd, ['ls-tree', '-z', tree]);
        const tipEntry = await this.git(cwd, ['ls-tree', '-z', tip, '--', '.qaap']);
        if (entries.status !== 0 || tipEntry.status !== 0) {
            throw new Error(`git ls-tree failed: ${(entries.stderr || tipEntry.stderr).trim().slice(0, 300)}`);
        }
        const isQaapEntry = (entry: string): boolean => entry.slice(entry.indexOf('\t') + 1) === '.qaap';
        const list = entries.stdout.split('\0').filter(entry => !!entry);
        const current = list.find(isQaapEntry);
        const kept = tipEntry.stdout.split('\0').find(entry => !!entry && isQaapEntry(entry));
        if (current === kept) {
            return tree;
        }
        const rewritten = [...list.filter(entry => !isQaapEntry(entry)), ...(kept ? [kept] : [])];
        const made = await this.store.mutatingGit(cwd, ['mktree', '-z'], undefined, undefined, rewritten.map(entry => `${entry}\0`).join(''));
        const sha = made.stdout.trim();
        if (made.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
            throw new Error(`git mktree failed: ${made.stderr.trim().slice(0, 300)}`);
        }
        return sha;
    }

    protected async sameTree(cwd: string, left: string, right: string): Promise<boolean> {
        const result = await this.git(cwd, ['rev-parse', `${left}^{tree}`, `${right}^{tree}`]);
        const [a, b] = result.stdout.trim().split('\n');
        return result.status === 0 && !!a && a === b;
    }

    /** A commit on the task branch: the user's commit author when set, else `QAAP_GIT_USER_*`, else Qaap's default. */
    protected async commitTree(cwd: string, tree: string, parent: string | readonly string[], message: string, ownerLogin?: string): Promise<string> {
        const identity = resolveQaapGitCommitIdentity(this.gitPreferences?.get(ownerLogin), {
            name: process.env.QAAP_GIT_USER_NAME?.trim() || 'Qaap',
            email: process.env.QAAP_GIT_USER_EMAIL?.trim() || 'qaap@local',
        });
        const result = await this.git(cwd, [...qaapGitCommitIdentityArgs(identity), 'commit-tree', tree, ...[parent].flat().flatMap(sha => ['-p', sha]), '-m', message]);
        const sha = result.stdout.trim();
        if (result.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
            throw new Error(`git commit-tree failed: ${result.stderr.trim().slice(0, 300)}`);
        }
        return sha;
    }

    /** The conversation title, unless it is just derived from the first prompt (then it would leak the prompt). */
    protected userSetTitle(conv: QaapAgentConversation): string | undefined {
        const firstUser = conv.messages.find(message => message.role === 'user');
        const title = conv.title?.trim();
        if (!title || (firstUser && deriveConversationTitle(firstUser.content ?? '').trim() === title)) {
            return undefined;
        }
        const prompt = (firstUser?.content ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
        const stem = title.replace(/…$/, '').trim().toLowerCase();
        return stem && prompt.startsWith(stem) ? undefined : title;
    }

    protected conflictSummary(files: readonly string[]): string {
        const unique = [...new Set(files)].slice(0, 10);
        return unique.length ? unique.join(', ') : 'merge conflict';
    }

    protected async diffstat(cwd: string, baseSha: string | undefined, headSha: string | undefined): Promise<string | undefined> {
        if (!baseSha || !headSha) {
            return undefined;
        }
        const result = await this.git(cwd, ['--no-pager', 'diff', '--no-color', '--no-ext-diff', '--stat=100', baseSha, headSha]);
        return result.status === 0 ? result.stdout.trimEnd() : undefined;
    }

    /**
     * The verdict of the newest settled turn: persisted on its user message at settle time; the task
     * runner is only a fallback (turns settled before verdicts were persisted).
     */
    protected latestVerdict(conv: QaapAgentConversation): Omit<QaapAgentTurnVerdict, 'settledAt'> | undefined {
        const lastUser = [...conv.messages].reverse().find(message => message.role === 'user' && (message.turnVerdict || message.taskId));
        if (lastUser?.turnVerdict) {
            return lastUser.turnVerdict;
        }
        const task = lastUser?.taskId
            ? (typeof this.store.taskRunner.get === 'function'
                ? this.store.taskRunner.get(lastUser.taskId)
                : this.store.taskRunner.list().find(candidate => candidate.id === lastUser.taskId))
            : undefined;
        return task ? {
            taskState: task.state,
            ...(task.verification ? { verification: task.verification } : {}),
            ...(task.review ? { review: task.review } : {}),
        } : undefined;
    }

    /**
     * The verdict of the turn that made the change, when the newest ones changed nothing: a question or a background job that ends
     * after it does not undo its checks.
     */
    protected changeVerdict(conv: QaapAgentConversation): Pick<QaapTaskPullRequestBodyInput, 'verification' | 'unfinishedCheck'> {
        const verdicts = conv.messages.filter(message => message.role === 'user' && message.turnVerdict).map(message => message.turnVerdict!).reverse();
        for (const { verification, closingReport } of verdicts) {
            if (verification && verification.status !== 'skipped') {
                // Out of time says nothing about the change. The turn itself was red for it; the ones after it are not.
                return verification.status === 'failed' && verification.summary.includes('The command timed out.') && verdicts[0].verification !== verification
                    ? { unfinishedCheck: verification.command } : { verification };
            }
            if (closingReport?.diff?.files !== 0) {
                return {};
            }
        }
        return {};
    }

    /** What the pull request is called: the title the user gave the task, else what the agent says it does, else its first words. */
    protected pullRequestTitle(conv: QaapAgentConversation): string {
        return this.userSetTitle(conv) ?? this.proposalOf(conv)?.title ?? conv.title.replace(/^@[\w-]+[\s,:]+(?=\S)/, '');
    }

    /** What the agent says the change does. A turn that only repairs the pull request would describe the repair, so it does not count. */
    protected proposalOf(conv: QaapAgentConversation): QaapPullRequestProposal | undefined {
        const repairs = new Set(conv.messages.filter(message => message.pullRequestWake).map(message => message.id));
        return findQaapPullRequestProposal(conv.messages.filter(message => !message.runUserMessageId || !repairs.has(message.runUserMessageId)));
    }

    protected bodyInput(conv: QaapAgentConversation, verdict: Omit<QaapAgentTurnVerdict, 'settledAt'> | undefined): QaapTaskPullRequestBodyInput {
        const lastAgent = [...conv.messages].reverse().find(message => message.role === 'agent');
        const summary = lastAgent?.content?.trim()
            || (lastAgent?.segments ?? []).filter(segment => segment.type === 'text').map(segment => segment.content ?? '').join('\n').trim();
        const proposal = this.proposalOf(conv);
        const agentChecks = listQaapAgentRunChecks(conv.messages);
        return {
            summary: stripQaapControlMarkersForDisplay(summary),
            ...(verdict?.verification && verdict.verification.status !== 'skipped' ? { verification: verdict.verification } : this.changeVerdict(conv)),
            ...(proposal ? { proposal } : {}),
            ...(agentChecks.length > 0 ? { agentChecks } : {}),
            ...(verdict?.review ? { review: verdict.review } : {}),
            ...(verdict ? { taskState: verdict.taskState } : {}),
            ...(verdict?.blockedNeed ? { blockedNeed: verdict.blockedNeed } : {}),
            ...this.autofixBodyInput(conv),
        };
    }

    /**
     * What the PR autofix loop (doc/qaap-pr-autofix.md) adds to the body: a merge conflict with the base
     * and a stopped loop both make the pull request red ("Needs you"), so a later sync never undoes it.
     */
    protected autofixBodyInput(conv: QaapAgentConversation): Pick<QaapTaskPullRequestBodyInput, 'baseConflict' | 'autofixStopped'> {
        const watch = conv.pullRequestWatch;
        const pr = conv.taskPullRequest;
        // Rolled back (flag off): never keep a pull request red for a loop that no longer runs.
        if (!isPullRequestAutofixEnabled() || !watch || watch.mode !== 'autofix' || watch.state !== 'watching' || !watch.autofix || !pr?.number
            || watch.number !== pr.number || watch.owner.toLowerCase() !== pr.owner.toLowerCase() || watch.repo.toLowerCase() !== pr.repo.toLowerCase()) {
            return {};
        }
        const autofix = watch.autofix;
        return {
            ...(autofix.conflict ? { baseConflict: true } : {}),
            // `approval-required`: nothing was attempted, so it never turns the pull request red.
            ...(autofix.state === 'needs-you' && autofix.stopReason && autofix.stopReason !== 'approval-required'
                ? { autofixStopped: describePullRequestAutofixStop(autofix.stopReason, autofix.maxAttempts) } : {}),
        };
    }

    /**
     * No sync is waiting for its quiet period and none is running: the branch reflects every settled turn
     * (or the sync decided there was nothing to push). The PR autofix loop wakes the agent only then.
     */
    isSettled(conversationId: string): boolean {
        return !this.timers.has(conversationId) && !this.chains.has(conversationId);
    }

    /** Drops a token GitHub rejected (401), so the next authenticated request brings a fresh one. */
    forgetOwnerToken(ownerLogin: string | undefined, token: string): void {
        this.ownerTokens?.forget(ownerLogin?.trim() || QAAP_SKIP_AUTH_USER_LOGIN, token);
        if (this.desktopOwnerToken !== undefined && token === this.desktopOwnerToken) {
            this.desktopOwnerToken = undefined;
            this.desktopCredentials?.invalidate();
        }
    }

    /**
     * Resolves the desktop credential (`gh auth token` / `GH_TOKEN`) for a skip-auth owner when no session token
     * exists for that login, so {@link resolveOwnerToken} can answer synchronously. Does nothing elsewhere.
     */
    async prepareOwnerToken(ownerLogin: string | undefined): Promise<void> {
        if (this.isTestMode() || this.isTenantBackendMode()) {
            return;
        }
        if (!this.isDesktopSkipAuthOwner(ownerLogin) || this.desktopCredentials?.mode() !== 'desktop') {
            return;
        }
        if (this.sessions?.findAccessTokenForLogin(ownerLogin) || (ownerLogin && this.ownerTokens?.get(ownerLogin))) {
            return;
        }
        this.desktopOwnerToken = (await this.desktopCredentials.resolve().catch(() => undefined))?.token;
    }

    /** Whether `ownerLogin` names the local skip-auth user: blank, or {@link QAAP_SKIP_AUTH_USER_LOGIN} (any casing). */
    protected isDesktopSkipAuthOwner(ownerLogin: string | undefined): boolean {
        const login = ownerLogin?.trim().toLowerCase() ?? '';
        return !login || login === QAAP_SKIP_AUTH_USER_LOGIN.toLowerCase();
    }

    /**
     * When the pull request opens, a conversation without its own autofix choice takes the user's default as its explicit
     * choice, so the thread and the Settings switch keep showing what the loop does. Does nothing when autofix is off.
     */
    protected freezeAutofixDefault(conv: QaapAgentConversation): void {
        if (conv.taskPullRequestAutofix !== undefined || !isPullRequestAutofixEnabled()) {
            return;
        }
        const autofixByDefault = this.gitPreferences?.get(conv.ownerLogin).autofixByDefault ?? true;
        this.store.update(conv.id, { taskPullRequestAutofix: autofixByDefault });
    }

    /** Opens the conversation's PR or rewrites its evidence section; keeps draft state and label in step with `red`. */
    protected async upsertPullRequest(
        conv: QaapAgentConversation,
        state: QaapTaskPullRequest,
        token: string,
        bodyInput: QaapTaskPullRequestBodyInput,
        red: boolean,
        /** False when GitHub could not confirm the pull request is open: labels and draft state wait for the next sync. */
        labelsAndDraftAllowed: boolean,
        /** Whether the pull request is a draft: `red`, or always under the user's `draft` pull request mode. */
        draft: boolean,
    ): Promise<{ readonly pr: QaapTaskPullRequest; readonly draft: boolean | undefined }> {
        const section = buildTaskPullRequestEvidenceSection(bodyInput);
        let title = buildTaskPullRequestTitle(this.pullRequestTitle(conv), red);
        let publishedTitle = title;
        if (!state.headSha || !state.baseBranch) {
            return { pr: state, draft: undefined };
        }
        /** The draft state GitHub has after this call (undefined when nothing was read or written). */
        let resultingDraft: boolean | undefined;
        const baseBranch = state.baseBranch;
        let record: QaapGithubPullRequestRecord;
        if (!state.number) {
            record = await this.withRetry(() => this.github.createPull(token, {
                owner: state.owner, repo: state.repo, title, head: state.branch, base: baseBranch, body: section, draft,
            }));
            resultingDraft = record.draft;
            // Persist the number before labelling: when the label fails, the retry must update this PR, not open another.
            this.record(conv.id, {
                ...state,
                number: record.number,
                url: record.url,
                publishedTitle,
                ...(record.nodeId ? { nodeId: record.nodeId } : {}),
                ...(record.authorLogin ? { authorLogin: record.authorLogin } : {}),
            }, {});
            this.freezeAutofixDefault(conv);
            if (red) {
                await this.withRetry(() => this.github.addLabel(token, state.owner, state.repo, record.number, QAAP_TASK_PR_ATTENTION_LABEL));
            }
        } else {
            const pullNumber = state.number;
            const existing = await this.withRetry(() => this.github.getPull(token, state.owner, state.repo, pullNumber));
            // Someone gave it another title on GitHub: only the mark of a red pull request is still ours.
            if (state.publishedTitle && existing.title && existing.title !== state.publishedTitle) {
                title = buildTaskPullRequestTitle(existing.title, red);
                publishedTitle = state.publishedTitle;
            }
            record = await this.withRetry(() => this.github.updatePull(token, {
                owner: state.owner, repo: state.repo, number: pullNumber, title, body: mergeTaskPullRequestBody(existing.body, section),
            }));
            // The draft state GitHub has before any change below; the user may have set it on GitHub.
            resultingDraft = existing.draft;
            if (labelsAndDraftAllowed) {
                if (red) {
                    await this.withRetry(() => this.github.addLabel(token, state.owner, state.repo, pullNumber, QAAP_TASK_PR_ATTENTION_LABEL));
                } else if (state.state === 'draft-needs-attention') {
                    await this.withRetry(() => this.github.removeLabel(token, state.owner, state.repo, pullNumber, QAAP_TASK_PR_ATTENTION_LABEL));
                }
                const nodeId = existing.nodeId ?? state.nodeId;
                // Red makes it a draft. Ready again only when Qaap itself made it a draft for red and this turn is green (and the
                // user does not want drafts); otherwise the draft state the user chose on GitHub stays as it is.
                const wantedDraft = red || (state.state === 'draft-needs-attention' && !draft ? false : existing.draft);
                if (nodeId && existing.state === 'open' && existing.draft !== wantedDraft) {
                    await this.withRetry(() => this.github.setDraft(token, nodeId, wantedDraft));
                    resultingDraft = wantedDraft;
                }
            }
        }
        return {
            pr: {
                ...state,
                number: record.number,
                url: record.url,
                publishedTitle,
                ...(record.nodeId ? { nodeId: record.nodeId } : {}),
                ...(record.authorLogin ? { authorLogin: record.authorLogin } : {}),
            },
            draft: resultingDraft,
        };
    }

    /** Evidence ids (PNG screenshots) referenced by the conversation, oldest first, newest {@link MAX_SCREENSHOTS}. */
    protected collectEvidenceIds(conv: QaapAgentConversation): string[] {
        const ids: string[] = [];
        for (const message of conv.messages) {
            for (const match of (message.content ?? '').matchAll(EVIDENCE_ID)) {
                const id = match[1].toLowerCase();
                if (!ids.includes(id) && fs.existsSync(path.join(this.evidenceDirectory(conv.id), `${id}.png`))) {
                    ids.push(id);
                }
            }
        }
        return ids.slice(-MAX_SCREENSHOTS);
    }

    protected evidenceDirectory(conversationId: string): string {
        return path.join(VISUAL_EVIDENCE_DIR, conversationId);
    }

    /**
     * Pushes the screenshots as a commit on `refs/qaap/evidence/<conversationId>` (parent: the previous
     * evidence commit), built in a backend-owned bare repository so the PNGs never enter the project's
     * object store, the diff or the branch list. Public repositories get no screenshots unless
     * `QAAP_TASK_PR_PUBLIC_SCREENSHOTS=1`: a capture can leak data.
     */
    protected async publishScreenshots(
        conv: QaapAgentConversation,
        state: QaapTaskPullRequest,
        destination: QaapTaskPullRequestDestination,
        token: string,
        evidenceIds: readonly string[],
    ): Promise<{ state: Pick<QaapTaskPullRequest, 'evidenceSha' | 'evidenceIds'>; links: QaapTaskPullRequestScreenshot[]; omittedReason?: string }> {
        const keep = { evidenceSha: state.evidenceSha, evidenceIds: state.evidenceIds };
        if (evidenceIds.length === 0) {
            return { state: keep, links: [] };
        }
        if (!state.repoPrivate && process.env.QAAP_TASK_PR_PUBLIC_SCREENSHOTS !== '1') {
            return {
                state: { evidenceSha: state.evidenceSha, evidenceIds: [...evidenceIds] }, links: [],
                omittedReason: nls.localize('qaap/taskPullRequest/screenshotsPublic',
                    'Screenshots are not published on public repositories; open the task in Qaap to see them.'),
            };
        }
        let evidenceSha = state.evidenceSha;
        if (!evidenceSha || evidenceIds.join(',') !== (state.evidenceIds ?? []).join(',')) {
            evidenceSha = await this.commitEvidence(conv.id, evidenceIds, state.evidenceSha);
            const pushedSha = evidenceSha;
            await this.withRetry(() => this.pushEvidence(destination, token, conv.id, pushedSha));
        }
        const links = evidenceIds.map((id, index) => ({
            url: `https://github.com/${state.owner}/${state.repo}/raw/${evidenceSha}/screenshots/${id}.png`,
            label: nls.localize('qaap/taskPullRequest/screenshotLabel', 'Preview {0}', String(index + 1)),
        }));
        return { state: { evidenceSha, evidenceIds: [...evidenceIds] }, links };
    }

    protected evidenceRepository(conversationId: string): string {
        return path.join(path.dirname(VISUAL_EVIDENCE_DIR), 'task-pr-evidence', `${conversationId}.git`);
    }

    protected async commitEvidence(conversationId: string, evidenceIds: readonly string[], parent: string | undefined): Promise<string> {
        const gitDir = this.evidenceRepository(conversationId);
        if (!fs.existsSync(path.join(gitDir, 'objects'))) {
            await fs.promises.mkdir(path.dirname(gitDir), { recursive: true, mode: 0o700 });
            await this.backendGit(['init', '--bare', '--quiet', gitDir]);
        }
        const index = path.join(os.tmpdir(), `qaap-task-pr-evidence-${randomUUID()}.index`);
        const env = { ...process.env, GIT_INDEX_FILE: index };
        try {
            for (const id of evidenceIds) {
                const blob = (await this.backendGit(['--git-dir', gitDir, 'hash-object', '-w', path.join(this.evidenceDirectory(conversationId), `${id}.png`)])).trim();
                await this.backendGit(['--git-dir', gitDir, 'update-index', '--add', '--cacheinfo', `100644,${blob},screenshots/${id}.png`], env);
            }
            const tree = (await this.backendGit(['--git-dir', gitDir, 'write-tree'], env)).trim();
            const hasParent = !!parent && (await runGitAsync('git', ['--git-dir', gitDir, 'cat-file', '-e', `${parent}^{commit}`], { cwd: os.tmpdir(), timeoutMs: 10_000 })).status === 0;
            const commit = (await this.backendGit(['--git-dir', gitDir, '-c', 'user.name=Qaap', '-c', 'user.email=qaap@local', 'commit-tree', tree,
                ...(hasParent && parent ? ['-p', parent] : []), '-m', `Qaap task ${conversationId} evidence`])).trim();
            await this.backendGit(['--git-dir', gitDir, 'update-ref', `refs/qaap/evidence/${conversationId}`, commit]);
            return commit;
        } finally {
            await fs.promises.rm(index, { force: true }).catch(() => undefined);
        }
    }

    protected async pushEvidence(destination: QaapTaskPullRequestDestination, token: string, conversationId: string, sha: string): Promise<void> {
        const gitDir = this.evidenceRepository(conversationId);
        const ref = `refs/qaap/evidence/${conversationId}`;
        if (destination.localRemote) {
            await this.backendGit(['--git-dir', gitDir, 'push', '--quiet', destination.localRemote, `${sha}:${ref}`]);
            return;
        }
        if (!this.hostedPush) {
            throw new Error('hosted push is not available');
        }
        await this.hostedPush.push({
            objectsDirectory: path.join(gitDir, 'objects'),
            url: `https://github.com/${destination.owner}/${destination.repo}.git`,
            sha,
            ref,
            token,
        });
    }

    /** Pushes `sha` from the project checkout to `ref`: hosted push with the owner's token, or a plain push to the e2e bare remote. */
    protected async pushCommit(destination: QaapTaskPullRequestDestination, token: string, sha: string, ref: string, cwd: string, force = false): Promise<void> {
        if (destination.localRemote) {
            const pushed = await this.git(cwd, ['push', '--quiet', destination.localRemote, `${force ? '+' : ''}${sha}:${ref}`]);
            if (pushed.status !== 0) {
                throw new Error(`git push failed: ${pushed.stderr.trim().slice(0, 300)}`);
            }
            return;
        }
        if (!this.hostedPush || !destination.objectsDirectory) {
            throw new Error('hosted push is not available');
        }
        await this.hostedPush.push({
            objectsDirectory: destination.objectsDirectory,
            url: `https://github.com/${destination.owner}/${destination.repo}.git`,
            sha,
            ref,
            token,
            ...(force ? { force: true } : {}),
        });
    }

    /** The issue a task started from GitHub closes, when the PR goes to that same repository. */
    protected closesIssue(conv: QaapAgentConversation, destination: { owner: string; repo: string }): number | undefined {
        const origin = conv.externalTask;
        return origin?.source === 'github'
            && origin.owner.toLowerCase() === destination.owner.toLowerCase()
            && origin.repo.toLowerCase() === destination.repo.toLowerCase()
            ? origin.issueNumber : undefined;
    }

    /** The owner's GitHub token (by login, request-less); the test token only in {@link isTestMode}. */
    protected resolveToken(conv: QaapAgentConversation): string | undefined {
        return this.resolveOwnerToken(conv.ownerLogin);
    }

    /** {@link resolveToken} by login: also used to answer GitHub issues that started a task. */
    resolveOwnerToken(ownerLogin: string | undefined): string | undefined {
        if (this.isTestMode()) {
            return process.env.QAAP_TASK_PR_TEST_TOKEN?.trim();
        }
        if (this.isTenantBackendMode()) {
            // A per-tenant backend has no shared session store; the control-plane proxy hands it the
            // owner's token per request (HMAC tenant assertion) and the auth guard keeps it in memory.
            return ownerLogin ? this.ownerTokens?.get(ownerLogin) : undefined;
        }
        const stored = this.sessions?.findAccessTokenForLogin(ownerLogin) ?? (ownerLogin ? this.ownerTokens?.get(ownerLogin) : undefined);
        if (stored) {
            return stored;
        }
        if (this.isDesktopSkipAuthOwner(ownerLogin) && this.desktopCredentials?.mode() === 'desktop') {
            return this.desktopOwnerToken;
        }
        return undefined;
    }

    protected isTenantBackendMode(env: NodeJS.ProcessEnv = process.env): boolean {
        return /^(1|true)$/i.test(env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '');
    }

    /** Retry delays for transient failures: `QAAP_TASK_PR_RETRY_DELAYS_MS` (comma-separated), default 2 s, 8 s, 30 s. */
    protected retryDelaysMs(): number[] {
        const configured = process.env.QAAP_TASK_PR_RETRY_DELAYS_MS?.split(',')
            .map(value => Number.parseInt(value.trim(), 10))
            .filter(value => Number.isInteger(value) && value >= 0);
        return configured && configured.length > 0 ? configured.slice(0, 5) : [2_000, 8_000, 30_000];
    }

    /**
     * Runs `operation`, retrying transient failures (network errors, 5xx, 429 and 403 secondary rate
     * limits) after each of {@link retryDelaysMs}. 401, 422 and every other error fail at once.
     */
    protected async withRetry<T>(operation: () => Promise<T>): Promise<T> {
        const delays = this.retryDelaysMs();
        for (let attempt = 0; ; attempt++) {
            try {
                return await operation();
            } catch (error) {
                if (attempt >= delays.length || !this.isRetryable(error)) {
                    throw error;
                }
                await new Promise(resolve => setTimeout(resolve, delays[attempt]));
            }
        }
    }

    isRetryable(error: unknown): boolean {
        if (error instanceof GithubApiError) {
            return error.status >= 500 || error.status === 429 || (error.status === 403 && error.rateLimited);
        }
        const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : String(error);
        return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|timed out|Could not resolve host|Failed to connect|unable to access|The requested URL returned error: 5\d\d|HTTP 5\d\d|RPC failed|early EOF|remote end hung up/i
            .test(message);
    }

    /** Resolves `{ owner, repo }` for `conv`'s GitHub repository, reusing the same hosted/local resolver. */
    async resolveRepository(conv: QaapAgentConversation): Promise<{ readonly owner: string; readonly repo: string } | undefined> {
        const destination = await this.resolveDestination(conv);
        return destination ? { owner: destination.owner, repo: destination.repo } : undefined;
    }

    /**
     * The GitHub project of the checkout, from backend-held state only ({@link QaapHostedProjectResolver}).
     * In {@link isTestMode} a local bare `origin` (`…/<owner>/<repo>.git`) is accepted as well.
     */
    protected async resolveDestination(conv: QaapAgentConversation): Promise<QaapTaskPullRequestDestination | undefined> {
        if (this.isTestMode()) {
            return this.resolveLocalTestRemote(conv.cwd);
        }
        if (!this.projectResolver) {
            return undefined;
        }
        return this.projectResolver.resolve(conv.ownerLogin, conv.cwd, async (cwd, args) => {
            const result = await this.git(cwd, args);
            if (result.status !== 0) {
                throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
            }
            return result.stdout;
        });
    }

    protected async resolveLocalTestRemote(cwd: string): Promise<QaapTaskPullRequestDestination | undefined> {
        const url = (await this.git(cwd, ['remote', 'get-url', 'origin'])).stdout.trim();
        const remote = url.startsWith('file://') ? url.slice('file://'.length) : url;
        if (!path.isAbsolute(remote) || !remote.endsWith('.git') || !fs.existsSync(path.join(remote, 'objects'))) {
            return undefined;
        }
        const repo = path.basename(remote, '.git');
        const owner = path.basename(path.dirname(remote));
        return { owner, repo, localRemote: remote };
    }

    /** Merges of the base branch into a task's pull request, whose conflicts the agent settles. */
    protected readonly baseMerger = new QaapPullRequestBaseMerger(
        (cwd, args, env, timeoutMs, input) => this.store.mutatingGit(cwd, args, env, timeoutMs, input),
        (cwd, args, env, timeoutMs) => this.store.mutatingGitBuffer(cwd, args, timeoutMs, env),
    );

    /**
     * Starts settling the conflict of the task's pull request with its base branch: what Git merges by itself is pushed at
     * once; otherwise the conflicting files wait for the agent in a folder of the workspace, which never reaches the branch.
     * Runs in the conversation's queue, so never while a turn of it is being pushed.
     */
    prepareBaseMerge(conversationId: string, baseBranch: string): Promise<QaapPullRequestBaseMergePreparation> {
        return this.enqueue(conversationId, async () => {
            const context = await this.baseMergeContext(conversationId);
            const { conv, pr, destination, token } = context;
            const ref = `refs/heads/${baseBranch}`;
            const baseSha = await this.withRetry(() => this.readRemoteHead(destination, token, ref, conv.cwd));
            if (!baseSha || !await this.fetchRemoteHead(conv, destination, token, ref, baseSha, pr)) {
                throw new Error(nls.localize('qaap/taskPullRequest/baseUnreadable', 'the branch {0} could not be read from GitHub', baseBranch));
            }
            return this.store.runSerializedGit(conv.cwd, async () => {
                const attempt = await this.baseMerger.attempt(conv.cwd, pr.headSha, baseSha);
                if (attempt.kind === 'unsupported') {
                    return attempt;
                }
                if (attempt.kind === 'merged') {
                    await this.pushBaseMerge(context, attempt.tree, baseBranch, baseSha);
                    return { kind: 'pushed' };
                }
                const directory = baseMergeDirectory(pr.number);
                await this.baseMerger.write(conv.cwd, attempt, directory);
                return { kind: 'agent', directory, files: attempt.conflicts.map(conflict => conflict.path), baseSha, headSha: pr.headSha };
            });
        });
    }

    /**
     * Joins what the agent settled to the rest of the merge and pushes it, on top of whatever its turn changed besides. When it
     * cannot be pushed it throws, and what the agent settled stays for another try.
     */
    finishBaseMerge(
        conversationId: string, baseBranch: string, prepared: { readonly baseSha: string; readonly headSha: string },
    ): Promise<QaapPullRequestBaseMergeOutcome> {
        return this.enqueue(conversationId, async () => {
            const context = await this.baseMergeContext(conversationId);
            const { conv, pr, destination, token } = context;
            const directory = baseMergeDirectory(pr.number);
            const remoteHead = await this.withRetry(() => this.readRemoteHead(destination, token, `refs/heads/${pr.branch}`, conv.cwd));
            return this.store.runSerializedGit(conv.cwd, async (): Promise<QaapPullRequestBaseMergeOutcome> => {
                const outcome = async (): Promise<QaapPullRequestBaseMergeOutcome> => {
                    if (remoteHead !== pr.headSha) {
                        return { kind: 'foreign' };
                    }
                    const resolution = await this.baseMerger.resolve(conv.cwd, pr.headSha, prepared.baseSha, prepared.headSha, directory);
                    if (resolution.kind !== 'merged') {
                        return { kind: resolution.kind };
                    }
                    const head = await this.pushBaseMerge(context, resolution.tree, baseBranch, prepared.baseSha);
                    // It is on the branch whatever happens here: a workspace that keeps its text only makes a later edit harder to join.
                    // Nor under a turn that began while it was pushed.
                    const now = this.store.get(conversationId);
                    const kept = now && this.isQuiescent(now)
                        ? await this.baseMerger.bringIn(conv.cwd, pr.headSha, head, resolution.settled).catch(() => resolution.settled) : resolution.settled;
                    this.recordSettled(conversationId, head, resolution.settled.filter(file => !kept.includes(file)));
                    return { kind: 'pushed', kept };
                };
                const result = await outcome();
                await this.baseMerger.clear(conv.cwd, directory).catch(() => undefined);
                return result;
            });
        });
    }

    protected recordSettled(conversationId: string, head: string, files: readonly string[]): void {
        const pr = this.store.get(conversationId)?.taskPullRequest;
        if (files.length > 0 && pr?.baseMerge?.headSha === head) {
            this.record(conversationId, { ...pr, baseMerge: { ...pr.baseMerge, settled: [...(pr.baseMerge.settled ?? []), { headSha: head, lastUserMessageId: pr.baseMerge.lastUserMessageId, files }] } }, {});
        }
    }

    protected async baseMergeContext(conversationId: string): Promise<QaapBaseMergeContext> {
        const conv = this.store.get(conversationId);
        const pr = conv?.taskPullRequest;
        const destination = conv && await this.resolveDestination(conv);
        await this.prepareOwnerToken(conv?.ownerLogin);
        const token = conv && this.resolveToken(conv);
        if (!conv || !pr?.number || !pr.headSha || isTaskPullRequestFinished(pr) || !destination || !token
            || `${destination.owner}/${destination.repo}`.toLowerCase() !== `${pr.owner}/${pr.repo}`.toLowerCase()) {
            throw new Error(nls.localize('qaap/taskPullRequest/noOpenPullRequest', 'the task has no open pull request Qaap can push to'));
        }
        return { conv, pr: { ...pr, number: pr.number, headSha: pr.headSha }, destination, token };
    }

    /** A merge commit of the branch and its base. Never forced: a push that arrived meanwhile wins. */
    protected async pushBaseMerge({ conv, pr, destination, token }: QaapBaseMergeContext, tree: string, baseBranch: string, baseSha: string): Promise<string> {
        const head = await this.commitTree(conv.cwd, tree, [pr.headSha, baseSha], `Merge ${baseBranch} into ${pr.branch}`, conv.ownerLogin);
        await this.withRetry(() => this.pushCommit(destination, token, head, `refs/heads/${pr.branch}`, conv.cwd));
        await this.git(conv.cwd, ['update-ref', `refs/qaap/task-pr/${conv.id}`, head]);
        const latest = this.store.get(conv.id)?.taskPullRequest ?? pr;
        // `baseSha` stays where the branch was cut: an undo of work older than this merge starts from there again.
        const at = Date.now();
        this.record(conv.id, {
            ...latest, headSha: head, baseBranch, updatedAt: at,
            baseMerge: {
                headSha: head, baseSha, at,
                ...(latest.lastUserMessageId ? { lastUserMessageId: latest.lastUserMessageId } : {}),
                ...(latest.ownCommits ? { ownCommits: latest.ownCommits } : {}),
                // A push of own commits since then has what they wrote.
                ...(latest.baseMerge?.settled && latest.baseMerge.ownCommits?.sha === latest.ownCommits?.sha ? { settled: latest.baseMerge.settled } : {}),
            },
        }, {});
        return head;
    }

    /** Last answer of {@link hasUnpublishedCommits} per conversation, for the commits and pull request state it was read from. */
    protected readonly unpublishedCommits = new Map<string, { readonly key: string; readonly pending: boolean }>();

    /**
     * Whether the user committed work in the task's own worktree that its open pull request does not have. The pull request is
     * built from what each turn changed, so commits made between turns (in the IDE, a terminal) never reach it by themselves.
     */
    async hasUnpublishedCommits(conversationId: string): Promise<boolean> {
        const conv = this.store.get(conversationId);
        const pr = conv && this.ownCommitsTarget(conv);
        if (!conv || !pr) {
            this.unpublishedCommits.delete(conversationId);
            return false;
        }
        return this.store.runSerializedGit(conv.cwd, async () => {
            const checkoutHead = await this.cleanCheckoutHead(conv.cwd);
            if (!checkoutHead) {
                return false;
            }
            const key = [checkoutHead, pr.headSha, pr.lastUserMessageId, pr.ownCommits?.sha].join(' ');
            const known = this.unpublishedCommits.get(conversationId);
            if (known?.key === key) {
                return known.pending;
            }
            const built = await this.withOwnCommits(conv, pr, pr.headSha, checkoutHead);
            // A conflict is offered too: pushing is what tells the user about it.
            const pending = !!built.conflict || !(await this.sameTree(conv.cwd, pr.headSha, built.tip));
            this.unpublishedCommits.set(conversationId, { key, pending });
            return pending;
        });
    }

    /**
     * Pushes to the task's open pull request what the user committed between turns, as one commit on top of its branch.
     * Never forced: a push of someone else is built upon. Throws with a message for the user when nothing was pushed.
     */
    pushOwnCommits(conversationId: string): Promise<QaapTaskPullRequest> {
        return this.enqueue(conversationId, async () => {
            const conv = this.store.get(conversationId);
            const target = conv && this.ownCommitsTarget(conv);
            const nothingNew = nls.localize('qaap/taskPullRequest/noNewCommits', 'There are no new commits to push to this pull request.');
            if (!conv || !target) {
                throw new Error(nothingNew);
            }
            const observed = await this.observeTaskPullRequest(conv);
            if (observed === 'merged' || observed === 'closed') {
                this.recordFinishedPullRequest(conversationId, { owner: target.owner, repo: target.repo, number: target.number }, observed);
                throw new Error(nls.localize('qaap/taskPullRequest/alreadyFinished', 'Pull request #{0} is already merged or closed, so nothing was pushed.', String(target.number)));
            }
            await this.prepareOwnerToken(conv.ownerLogin);
            if (!this.resolveToken(conv)) {
                throw new Error(this.signInMessage());
            }
            const { pr, destination, token } = await this.baseMergeContext(conversationId);
            try {
                const divergence = await this.reconcileRemoteHead(conv, pr, destination, token);
                if (divergence?.resolution === 'new-branch') {
                    throw new Error(nls.localize('qaap/taskPullRequest/branchRewritten', 'The branch {0} was rewritten on GitHub, so nothing was pushed.', pr.branch));
                }
                const tip = divergence?.remoteSha ?? pr.headSha;
                return await this.store.runSerializedGit(conv.cwd, async () => {
                    const checkoutHead = await this.cleanCheckoutHead(conv.cwd);
                    if (!checkoutHead) {
                        throw new Error(nls.localize('qaap/taskPullRequest/uncommitted', 'Commit or discard your changes first, then push.'));
                    }
                    const built = await this.withOwnCommits(conv, pr, tip, checkoutHead);
                    if (built.conflict) {
                        throw new Error(nls.localize('qaap/taskPullRequest/ownCommitsConflict',
                            'Your commits conflict with pull request #{0} ({1}), so nothing was pushed.', String(pr.number), built.conflict));
                    }
                    if (await this.sameTree(conv.cwd, tip, built.tip)) {
                        throw new Error(nothingNew);
                    }
                    const message = (await this.git(conv.cwd, ['log', '-1', '--format=%B', checkoutHead])).stdout.trim() || 'Update';
                    const mergedBase = await this.mergedBase(conv.cwd, pr.baseBranch, tip, checkoutHead);
                    const head = await this.commitTree(conv.cwd, `${built.tip}^{tree}`, mergedBase ? [tip, mergedBase] : tip, message, conv.ownerLogin);
                    await this.withRetry(() => this.pushCommit(destination, token, head, `refs/heads/${pr.branch}`, conv.cwd));
                    await this.git(conv.cwd, ['update-ref', `refs/qaap/task-pr/${conv.id}`, head]);
                    const pushed: QaapTaskPullRequest = {
                        ...(this.store.get(conversationId)?.taskPullRequest ?? pr), headSha: head, updatedAt: Date.now(),
                        ownCommits: { sha: checkoutHead, ...(pr.lastUserMessageId ? { lastUserMessageId: pr.lastUserMessageId } : {}) },
                        ...(divergence ? { divergence } : {}),
                    };
                    this.record(conversationId, pushed, {});
                    return pushed;
                });
            } catch (error) {
                if (this.isRejectedCredential(error)) {
                    this.forgetOwnerToken(conv.ownerLogin, token);
                    throw new Error(this.signInMessage());
                }
                throw error;
            }
        });
    }

    /**
     * The open pull request the user's commits can go to. Only of a task with its own worktree: a shared checkout also has
     * the commits of other tasks. Not while a turn runs, or while a turn or an undo is still to reach the branch.
     */
    protected ownCommitsTarget(conv: QaapAgentConversation): QaapBaseMergeContext['pr'] | undefined {
        const pr = conv.taskPullRequest;
        if (!pr?.number || !pr.headSha || isTaskPullRequestFinished(pr) || conv.archived
            || !conv.worktreeBranch || !conv.parallelBaseCwd || conv.cwd === conv.parallelBaseCwd
            || !this.isQuiescent(conv) || !isQaapConversationHandoffWritableHere(conv.handoff, resolveQaapHandoffSide())
            || this.latestRestoreAt(conv) > (pr.restoreSeenAt ?? 0) || this.collectNewTurns(conv, pr.lastUserMessageId).length > 0) {
            return undefined;
        }
        return { ...pr, number: pr.number, headSha: pr.headSha };
    }

    /** HEAD of a checkout without uncommitted work (Qaap's own files aside); `undefined` otherwise. */
    protected async cleanCheckoutHead(cwd: string): Promise<string | undefined> {
        const status = await this.git(cwd, ['status', '--porcelain', '--no-renames', '-z']);
        if (status.status !== 0 || status.stdout.split('\0').some(entry => !!entry && !isQaapOwnProjectFile(entry.slice(3)))) {
            return undefined;
        }
        const head = await this.git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
        return head.status === 0 ? head.stdout.trim() || undefined : undefined;
    }

    /**
     * `tip` with the net change of the checkout that the published turns do not explain. When the checkout has everything the
     * branch has (see {@link hasAllOfBranch}), that is simply the checkout. Otherwise what the pull request already has of
     * this checkout is rebuilt first: its state at the last push of own commits, or when the task started, with the base both
     * sides have by now and every turn published since. The difference from there to `checkoutHead` is what goes on top. A turn
     * that undid something the user had committed before it stays undone, and what others pushed to the branch is not touched.
     */
    protected async withOwnCommits(conv: QaapAgentConversation, pr: QaapTaskPullRequest, tip: string, checkoutHead: string): Promise<{ tip: string; conflict?: string }> {
        const cwd = conv.cwd;
        const own = pr.ownCommits && (await this.git(cwd, ['cat-file', '-e', `${pr.ownCommits.sha}^{commit}`])).status === 0 ? pr.ownCommits : undefined;
        const turns = this.collectNewTurns(conv, own?.lastUserMessageId);
        // The first turn of the task, published or not: commits made after a question to the agent count as well.
        const first = (conv.checkpoints ?? []).filter(checkpoint => checkpoint.kind === 'pre-turn' && !!checkpoint.commit)
            .reduce<QaapConversationCheckpoint | undefined>((earliest, checkpoint) => earliest && earliest.capturedAt <= checkpoint.capturedAt ? earliest : checkpoint, undefined);
        const start = own?.sha ?? first?.commit ?? turns[0]?.pre.commit;
        if (!start) {
            return { tip };
        }
        const normalized = (commit: string): Promise<string> => this.withoutQaapChanges(conv, tip, commit);
        const commitOf = async (tree: string, onto: string): Promise<string> =>
            await this.sameTree(cwd, onto, tree) ? onto : this.commitTree(cwd, tree, onto, 'Qaap own commits', conv.ownerLogin);
        if (first && tip === pr.headSha && await this.hasAllOfBranch(cwd, pr, await normalized(first.commit), checkoutHead, normalized)) {
            return { tip: await commitOf(`${await normalized(checkoutHead)}^{tree}`, tip) };
        }
        const settled = pr.baseMerge?.settled && pr.baseMerge.ownCommits?.sha === own?.sha ? pr.baseMerge.settled : [];
        let published = await normalized(start);
        const base = await this.sharedBase(cwd, pr.baseBranch, own?.sha, tip, checkoutHead);
        if (base) {
            const merged = await this.treeMerger.merge(cwd, await normalized(base.from), published, await normalized(base.to));
            if (merged.kind === 'merged') {
                // Files with a settled conflict get the base with their settlement: the turns before it do not fit on it.
                const deferred = [...new Set(settled.flatMap(entry => entry.files))];
                const tree = deferred.length > 0 ? await this.treeMerger.withFilesOf(cwd, merged.tree, published, deferred) : merged.tree;
                published = await commitOf(tree, published);
            }
        }
        const branchBase = pr.baseMerge?.baseSha ?? pr.baseSha;
        // What a settled conflict wrote to the checkout came from the pull request. A later push of own commits has it already.
        const settle = async (after: (lastUserMessageId: string | undefined) => boolean): Promise<void> => {
            for (const { headSha, files } of settled.filter(entry => after(entry.lastUserMessageId))) {
                published = await commitOf(await this.treeMerger.withFilesOf(cwd, published, await normalized(headSha), files), published);
            }
        };
        await settle(id => !turns.some(turn => turn.userMessage.id === id));
        for (const turn of turns) {
            const before = await normalized(turn.pre.commit);
            const after = await normalized(turn.post.commit);
            if (await this.sameTree(cwd, before, after)) {
                await settle(id => id === turn.userMessage.id);
                continue;
            }
            let merged = await this.treeMerger.merge(cwd, before, published, after);
            if (merged.kind === 'conflict' && branchBase) {
                // The turn did apply on the pull request, which had these files from a merge of the base: replay it on those.
                const onto = await this.treeMerger.withFilesOf(cwd, published, await normalized(branchBase), merged.conflicts);
                merged = await this.treeMerger.merge(cwd, before, await commitOf(onto, published), after);
            }
            if (merged.kind === 'conflict') {
                // Never guess here: work left out without a word is worse than a push that names the files.
                return { tip, conflict: this.conflictSummary(merged.conflicts) };
            }
            published = await commitOf(merged.tree, published);
            await settle(id => id === turn.userMessage.id);
        }
        const result = await this.treeMerger.merge(cwd, published, tip, await normalized(checkoutHead));
        return result.kind === 'conflict' ? { tip, conflict: this.conflictSummary(result.conflicts) } : { tip: await commitOf(result.tree, tip) };
    }

    /**
     * Whether everything on the pull request's branch came from this checkout or from a base commit the checkout has too: then the
     * branch must end up equal to it. Not when someone else pushed to the branch, when it follows a merged or closed pull request
     * (the checkout still has what that one carried, and a closed one was turned down), nor when the worktree was cut from work that
     * is not on the base branch (commits of the main checkout that were never pushed): that is not part of this task.
     */
    protected async hasAllOfBranch(cwd: string, pr: QaapTaskPullRequest, start: string, checkoutHead: string, normalized: (commit: string) => Promise<string>): Promise<boolean> {
        const baseSha = pr.baseMerge?.baseSha ?? pr.baseSha;
        if (pr.divergence?.resolution === 'built-on-remote' || pr.divergence?.previousState || !pr.baseBranch || !baseSha || !(await this.isAncestor(cwd, baseSha, checkoutHead))) {
            return false;
        }
        const own = await this.git(cwd, ['rev-list', '--first-parent', checkoutHead, `^refs/remotes/origin/${pr.baseBranch}`]);
        const firstOwn = own.stdout.trim().split('\n').pop();
        return own.status === 0 && !!firstOwn && this.sameTree(cwd, start, await normalized(`${firstOwn}^`));
    }

    /**
     * How far the base branch advanced on both sides since the checkout's `start` (a commit, or the point its branch was cut
     * from): `undefined` when it did not, or when that cannot be told.
     */
    protected async sharedBase(cwd: string, baseBranch: string | undefined, start: string | undefined, tip: string, checkoutHead: string):
        Promise<{ readonly from: string; readonly to: string } | undefined> {
        if (!baseBranch) {
            return undefined;
        }
        const read = async (args: string[]): Promise<string | undefined> => {
            const result = await this.git(cwd, args);
            return result.status === 0 ? result.stdout.trim().split('\n').pop() || undefined : undefined;
        };
        const base = `refs/remotes/origin/${baseBranch}`;
        const [inCheckout, onBranch] = [await read(['merge-base', checkoutHead, base]), await read(['merge-base', tip, base])];
        const to = inCheckout && onBranch && await read(['merge-base', inCheckout, onBranch]);
        // Own commits follow the first parent; a merge of the base comes in as the second one.
        const firstOwn = start ? undefined : await read(['rev-list', '--first-parent', checkoutHead, `^${base}`]);
        const from = start ? await read(['merge-base', start, base]) : firstOwn && await read(['rev-parse', '--verify', '--quiet', `${firstOwn}^`]);
        return from && to && from !== to && await this.isAncestor(cwd, from, to) ? { from, to } : undefined;
    }

    /**
     * The commit of the base branch the user merged into the checkout, when the pull request's branch does not have it yet. It
     * becomes a parent of what is pushed: otherwise GitHub would show everything merged from the base as part of the change.
     */
    protected async mergedBase(cwd: string, baseBranch: string | undefined, tip: string, checkoutHead: string): Promise<string | undefined> {
        if (!baseBranch) {
            return undefined;
        }
        const found = await this.git(cwd, ['merge-base', checkoutHead, `refs/remotes/origin/${baseBranch}`]);
        const sha = found.status === 0 ? found.stdout.trim() : '';
        return sha && !(await this.isAncestor(cwd, sha, tip)) ? sha : undefined;
    }

    /** Runs `job` after what the conversation's queue holds; its failure is the caller's, not the queue's. */
    protected enqueue<T>(conversationId: string, job: () => Promise<T>): Promise<T> {
        const result = (this.chains.get(conversationId) ?? Promise.resolve()).then(job).finally(() => {
            // Before the caller goes on: it asks at once whether the queue is empty.
            if (this.chains.get(conversationId) === link) {
                this.chains.delete(conversationId);
            }
        });
        const link: Promise<void> = result.then(() => undefined, () => undefined);
        this.chains.set(conversationId, link);
        return result;
    }

    /** Three-way tree merges that also work on git < 2.40 (no `merge-tree --merge-base`); the support probe is cached. */
    protected readonly treeMerger = new QaapGitTreeMerger(
        (cwd, args, env, timeoutMs, input) => this.store.mutatingGit(cwd, args, env, timeoutMs, input),
        (cwd, args, env, timeoutMs) => this.store.mutatingGitBuffer(cwd, args, timeoutMs, env),
    );

    /** Git in the project checkout, as the tenant (the store's hardened runner). */
    protected git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<QaapGitRunResult> {
        return this.store.mutatingGit(cwd, args, env);
    }

    /** Git as the backend uid on backend-owned directories (the evidence repository). */
    protected async backendGit(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
        const result = await runGitAsync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: os.tmpdir(), env: env ?? process.env, timeoutMs: 60_000 });
        if (result.status !== 0) {
            throw new Error(`git ${args.find(arg => !arg.startsWith('-') && !arg.includes('/')) ?? ''} failed: ${result.stderr.trim().slice(0, 300)}`);
        }
        return result.stdout;
    }

    protected describeError(error: unknown): string {
        const message = error instanceof Error ? error.message : String(error);
        return message.replace(/\s+/g, ' ').trim().slice(0, 400) || 'unknown error';
    }

    protected logSkipOnce(conversationId: string, reason: string): void {
        const key = `${conversationId}:${reason}`;
        if (!this.skipLogged.has(key)) {
            this.skipLogged.add(key);
            console.info(`[qaap-task-pr] ${conversationId}: skipped, ${reason}.`);
        }
    }
}
