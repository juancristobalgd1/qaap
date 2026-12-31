// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, named, optional } from '@theia/core/shared/inversify';
import { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { BackendApplicationContribution, FileUri } from '@theia/core/lib/node';
import { WorkspaceServer } from '@theia/workspace/lib/common';
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomBytes } from 'crypto';
import { existsSync, readdirSync, realpathSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
    QAAP_AUTH_API_PATH,
    QAAP_AUTH_SESSION_COOKIE,
    QAAP_GITHUB_API_PATH,
    QAAP_HEALTH_API_PATH,
    QAAP_GITHUB_OAUTH_CALLBACK_PATH,
    QAAP_GITHUB_OAUTH_START_PATH,
    type QaapGithubCreateRepositoryRequest,
    type QaapGithubJobLogResponse,
    type QaapGithubMergePullRequestRequest,
    type QaapGithubRerunFailedJobsRequest,
    type QaapGithubPullRequestWriteRequest,
    QAAP_GITHUB_BODY_MAX_LENGTH,
    type QaapGithubOpenRepositoryRequest,
    type QaapGithubOpenRepositoryResponse,
    type QaapGithubRepositorySummary,
    type QaapGithubWorkspaceJobRequest,
    type QaapProjectSessionSummary,
    type QaapProjectSessionUpsertRequest,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { parseQaapGithubRepositoryInput } from '@theia/qaap-adapters/lib/common/qaap-github-repository-input';
import {
    QaapBillingQuota,
    QaapPlanRepoLimitError,
    QaapPlanStorageLimitError,
} from '@theia/qaap-adapters/lib/common/qaap-billing-quota';
import { QAAP_PLAN_LIMIT_CODE, QAAP_PLAN_REPO_LIMIT_CODE } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';
import {
    isPathUnderUserWorkspace,
    parseGithubFullNameFromWorkspacePath,
    qaapWorktreesContainerSourceName,
    resolveQaapConversationWorktreeRoots,
    resolveQaapReposRoot,
    resolveRepositoryWorkspacePath,
    resolveUserReposRoot,
    safeUserIdSegment,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import {
    QaapTenantProcessExecutor,
    type QaapTenantProcessExecutor as QaapTenantProcessExecutorContract,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-process';
import {
    createGithubRepository,
    exchangeGithubCode,
    fetchGithubIssueDetail,
    fetchGithubPullRequestDetail,
    fetchGithubPullRequestDiff,
    fetchGithubPullRequestNumberForBranch,
    fetchGithubRepositoryPullRequestRefs,
    fetchGithubPullRequests,
    fetchAccessibleGithubRepository,
    listGithubRepositories,
    fetchGithubRepository,
    fetchGithubUser,
    createGithubIssueComment,
    createGithubPullRequestReview,
    fetchGithubPullRequestRecord,
    fetchGithubActionsJobLogTail,
    mergeGithubPullRequest,
    rerunGithubWorkflowRunFailedJobs,
    updateGithubPullRequest,
    searchGithubIssues,
} from './qaap-github-api';
import { tailCiLog } from '../common/qaap-ci-log-tail';
import { seedEmptyRepository } from './qaap-github-seed-empty-repository';
import { githubRepositoryListCache } from './qaap-github-repository-list-cache';
import { QaapHostedGitFetch, type QaapHostedGitFetchResult } from './qaap-hosted-git-fetch';
import { QaapHostedGitPush } from './qaap-hosted-git-push';
import { QaapGithubPullRequestSearchService } from './qaap-github-pull-request-search-service';
import {
    buildGithubIssueSearchQueries,
    githubIssueSortParams,
    mergeGithubIssueSummaries,
    parseGithubIssueInvolvementFilter,
    parseGithubIssueSort,
    parseGithubIssueStateFilter,
} from '@theia/qaap-adapters/lib/common/qaap-github-issue-search';
import {
    parseGithubPullRequestStateFilter,
    parseGithubPullRequestViewFilter,
} from '@theia/qaap-adapters/lib/common/qaap-github-pull-request-search';
import { readQaapGithubOAuthConfig } from './qaap-github-oauth-config';
import { readBackendDefaultAgentId } from './qaap-default-agent-id';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from './qaap-github-auth-guard';
import { QaapGithubDesktopCredentialSession } from './qaap-github-desktop-credential-session';
import { QaapApiTokenStore } from './qaap-api-token-store';
import { QaapGithubSessionStore } from './qaap-github-session-store';
import { QaapProjectSessionStore } from './qaap-project-session-store';
import { QaapRepositoryRemovalContribution, type QaapRepositoryRemoval } from './qaap-repository-removal-contribution';
import { QaapHostedWorktreeRegistry } from './qaap-hosted-worktree-registry';
import { qaapProjectRemovalIdentity } from '../common/qaap-project-removal-identity';
import { QaapDevPreviewPortRegistry } from './qaap-dev-preview-port-registry';
import { buildQaapLaunchHealthPayload, evaluateQaapProductionAuthReadiness } from './qaap-production-auth-readiness';
import { QaapHealthCheckContribution, type QaapHealthCheckResult } from './qaap-health-check-contribution';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';
import { QaapBetaAccessPolicy } from './qaap-beta-access-policy';
import { qaapMobileEntryProbeFields } from './qaap-mobile-entry-flag';
import { canSignalProcessGroup, isSelfOrUnsafeSignalTarget } from './qaap-dev-preview-port-listener';
import {
    QaapGitProgressParser,
    describeRepositoryImportFailure,
    redactGitCredentials,
    summarizeGitFailure,
    type QaapWorkspaceProgressReporter,
} from './qaap-git-clone-progress';
import {
    QaapGithubWorkspaceJobError,
    QaapGithubWorkspaceJobRegistry,
    type QaapGithubWorkspaceJobContext,
} from './qaap-github-workspace-jobs';
import { qaapGitReadEnv } from './qaap-child-process-env';
import { localProjectOwnerLogin, QAAP_LOCAL_PROJECTS_SEGMENT, resolveLocalProjectWorkspacePath } from './qaap-local-project-path';
import { QaapLinkedWorktree } from './qaap-linked-worktree';
import { QaapWorkspaceDirectoryAccess } from './qaap-workspace-directory-access';
import { QaapAsyncRoute } from './qaap-async-route';
import { QaapGithubDeviceFlowError, QaapGithubDeviceFlows } from './qaap-github-device-flow';
import { readQaapGithubDeviceFlowConfig } from './qaap-github-oauth-config';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { readQaapSkipAuthOsUsername, resolveQaapSkipAuthDisplayName } from './qaap-skip-auth-display-name';
import { sanitizeQaapOAuthReturnTo } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapOAuthStateBinding } from './qaap-oauth-state-binding';

/** Where a sign-in started from the desktop link page returns to (see `handleOAuthStart`). */
const QAAP_OAUTH_RETURN_TO_COOKIE = 'qaap_oauth_return';

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_OAUTH_SCOPE = 'read:user repo';
/** Branch names accepted by the pull request lookup: plain refs only, bounded length. */
const GITHUB_BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]{1,255}$/;
const THEIA_EMPTY_WINDOW_HASH = '!empty';
const GIT_OPERATION_TIMEOUT_MS = 120_000;
/**
 * One deadline for preparing a repository workspace (fetch, or clone + empty-repo seed). With the
 * GitHub lookup before it (30 s) this stays within the tenant proxy budget (180 s) and the browser's
 * 210 s open/clone/create timeout, so the user gets this server's error instead of a client abort.
 */
const WORKSPACE_PREPARE_TIMEOUT_MS = 150_000;
/**
 * Background imports (`/workspace-jobs`) are not bound to one HTTP request or the tenant proxy's
 * budget, so a large repository gets a longer overall deadline; the user can cancel at any time.
 */
const WORKSPACE_JOB_TIMEOUT_MS = 15 * 60_000;
/** Code of the answer to an import (open or clone) from a caller without a session; it is what clients read. */
const QAAP_IMPORT_SIGN_IN_REQUIRED_CODE = 'github_sign_in_required';

/** Message of that answer, localized when it is sent. */
function importSignInRequiredMessage(): string {
    return nls.localize('theia/qaap/githubImport/signInRequired', 'Sign in with GitHub to import repositories.');
}
/** GitHub answered 401 for the stored token (`fetchGithubRepository` attaches the status to its error). */
function isGithubUnauthorizedError(err: unknown): boolean {
    return (err as { status?: number } | undefined)?.status === 401;
}
/** Staging directories older than this belong to a crashed or abandoned clone and are removed. */
const STALE_CLONE_STAGING_MS = 30 * 60_000;

/** Bounds shared by the git calls of one request. */
interface QaapGitRunOptions {
    /** Absolute epoch-ms deadline shared by several calls; each call is still capped individually. */
    readonly deadline?: number;
    /** Aborted when the HTTP request that asked for the work went away (browser or proxy gave up). */
    readonly signal?: AbortSignal;
    /** Per-call cap overriding {@link QaapGithubOauthEndpoint.gitOperationTimeoutMs} (background jobs). */
    readonly operationTimeoutMs?: number;
    /** Receives raw stderr chunks, e.g. `--progress` output. */
    readonly onStderr?: (chunk: string) => void;
}

/** Progress + budget for one workspace preparation. */
interface QaapWorkspacePrepareOptions {
    readonly report?: QaapWorkspaceProgressReporter;
    /** Overall deadline for the preparation; defaults to {@link WORKSPACE_PREPARE_TIMEOUT_MS}. */
    readonly timeoutMs?: number;
}
const GIT_MAX_OUTPUT = 16 * 1024 * 1024;

/** Session id of a context built from the desktop credential; never stored, never sent to the client. */
const QAAP_DESKTOP_CREDENTIAL_SESSION_ID = 'desktop-credential';

/**
 * Placeholder user returned by `/auth/session` when `QAAP_SKIP_AUTH` is enabled. The login stays `dev`;
 * only the display name follows the OS account on the desktop app (see `resolveQaapSkipAuthDisplayName`).
 * @returns a fresh skip-auth user object for the current runtime
 */
function buildSkipAuthDevUser(): { provider: 'gitlab'; login: string; name: string } {
    return {
        provider: 'gitlab' as const,
        login: 'dev',
        name: resolveQaapSkipAuthDisplayName(isQaapDesktopRuntime(), readQaapSkipAuthOsUsername()),
    };
}

/** How long a consumed OAuth state still answers a duplicate callback with the same sign-in. */
const QAAP_OAUTH_DUPLICATE_CALLBACK_WINDOW_MS = 60_000;

/** Bytes of a job log kept from its end before the lines are cut (the UI shows the last 200 lines). */
const GITHUB_ACTIONS_LOG_READ_BYTES = 256 * 1024;

@injectable()
export class QaapGithubOauthEndpoint implements BackendApplicationContribution {
    @inject(QaapGithubSessionStore)
    protected readonly sessions: QaapGithubSessionStore;

    @inject(QaapApiTokenStore) @optional()
    protected readonly apiTokens: QaapApiTokenStore | undefined;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapProjectSessionStore)
    protected readonly projectSessions: QaapProjectSessionStore;

    @inject(WorkspaceServer)
    protected readonly workspaceServer: WorkspaceServer;

    @inject(QaapDevPreviewPortRegistry)
    protected readonly portRegistry: QaapDevPreviewPortRegistry;

    @inject(QaapBillingQuota) @optional()
    protected readonly billingQuota: QaapBillingQuota | undefined;

    /** Bound by qaap-cloud-workspace; hosted git must never execute on the shared backend. */
    @inject(QaapTenantProcessExecutor) @optional()
    protected readonly tenantProcess: QaapTenantProcessExecutorContract | undefined;

    /** GitHub clone/fetch with the user's token as this backend's uid (doc/qaap-github-token-boundary.md). */
    @inject(QaapHostedGitFetch)
    protected readonly hostedFetch: QaapHostedGitFetch;

    /** Pushes the empty-repository seed in hosted mode, where tenant git never gets the token. */
    @inject(QaapHostedGitPush)
    protected readonly hostedPush: QaapHostedGitPush;

    /** A stalled network operation must release the clone request and its workspace lock. */
    protected readonly gitOperationTimeoutMs = GIT_OPERATION_TIMEOUT_MS;

    protected readonly workspacePrepareTimeoutMs = WORKSPACE_PREPARE_TIMEOUT_MS;

    /** Cached GitHub search behind the Work Hub "all pull requests" navigator. */
    protected readonly pullRequestSearch = new QaapGithubPullRequestSearchService();

    protected readonly workspaceJobTimeoutMs = WORKSPACE_JOB_TIMEOUT_MS;
    /** Per user (lowercase login): repository paths being cloned under a reserved plan slot, with how many imports hold each. */
    protected pendingRepositoryClones?: Map<string, Map<string, number>>;
    /** Per user: tail of the chain that runs their plan checks one at a time (see reserveNewRepositorySlot). */
    protected repositorySlotQueues?: Map<string, Promise<void>>;

    @inject(QaapGithubWorkspaceJobRegistry) @optional()
    protected readonly workspaceJobs: QaapGithubWorkspaceJobRegistry | undefined;

    /** Desktop only: the user's own GitHub credential (gh, GH_TOKEN) when Qaap has no GitHub session. */
    @inject(QaapGithubDesktopCredentialSession) @optional()
    protected readonly desktopCredential: QaapGithubDesktopCredentialSession | undefined;

    /** Higher layers forget their state of a removed clone (terminals, conversations, recent workspaces). */
    @inject(ContributionProvider) @named(QaapRepositoryRemovalContribution) @optional()
    protected readonly removalContributions: ContributionProvider<QaapRepositoryRemovalContribution> | undefined;

    @inject(ContributionProvider) @named(QaapHealthCheckContribution) @optional()
    protected readonly healthChecks: ContributionProvider<QaapHealthCheckContribution> | undefined;

    @inject(QaapBackendLifecycle) @optional()
    protected readonly lifecycle: QaapBackendLifecycle | undefined;

    @inject(QaapHostedWorktreeRegistry) @optional()
    protected readonly worktreeRegistry: QaapHostedWorktreeRegistry | undefined;

    /** Grants the agent uid access to directories created after the tenant sweep (new local projects). */
    @inject(QaapWorkspaceDirectoryAccess) @optional()
    protected readonly workspaceDirectoryAccess: QaapWorkspaceDirectoryAccess | undefined;

    /**
     * Task worktrees live in `{root}/{tenant}/{slug}` below these roots (the current one and the temp-dir root of
     * worktrees made before the move); their `.git` file points into the clone.
     */
    protected readonly worktreesRoots = resolveQaapConversationWorktreeRoots();

    /** `login\0identity` of removals already forgotten by this process; see {@link forgetRemovedRepositories}. */
    protected readonly forgottenRemovals = new Set<string>();

    configure(app: Application): void {
        app.use(json());
        app.get(QAAP_GITHUB_OAUTH_START_PATH, (req, res) => this.handleOAuthStart(req, res));
        app.get(QAAP_GITHUB_OAUTH_CALLBACK_PATH, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleOAuthCallback(req, res)));
        app.get(QAAP_HEALTH_API_PATH, (req, res) => this.handleHealth(req, res));
        app.get(`${QAAP_AUTH_API_PATH}/config`, (req, res) => this.handleAuthConfig(req, res));
        app.get(`${QAAP_AUTH_API_PATH}/session`, (req, res) => this.handleAuthSession(req, res));
        // Desktop only (QAAP_DESKTOP=1); every other runtime answers 404 from these handlers.
        app.post(`${QAAP_GITHUB_API_PATH}/device/start`, QaapAsyncRoute.wrap('qaap-github-device', (req, res) => this.handleDeviceStart(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/device/poll`, QaapAsyncRoute.wrap('qaap-github-device', (req, res) => this.handleDevicePoll(req, res)));
        app.post(`${QAAP_AUTH_API_PATH}/signout`, (req, res) => this.handleSignOut(req, res));
        app.get(`${QAAP_GITHUB_API_PATH}/repositories`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubRepositories(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/repositories`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleCreateGithubRepository(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/repositories/open`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleCloneGithubRepository(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/local-projects`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleCreateLocalProject(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/workspace-jobs`, (req, res) => this.handleStartWorkspaceJob(req, res));
        app.get(`${QAAP_GITHUB_API_PATH}/workspace-jobs`, (req, res) => this.handleListWorkspaceJobs(req, res));
        app.get(`${QAAP_GITHUB_API_PATH}/workspace-jobs/:id`, (req, res) => this.handleGetWorkspaceJob(req, res));
        app.post(`${QAAP_GITHUB_API_PATH}/workspace-jobs/:id/cancel`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleCancelWorkspaceJob(req, res)));
        // POST, not GET: opening clones/pulls to disk, and SameSite=Lax only shields non-GET
        // requests from cross-site initiation (a top-level GET navigation would send the cookie).
        app.post(`${QAAP_GITHUB_API_PATH}/repositories/:owner/:repo/open`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleOpenGithubRepository(req, res)));
        app.delete(`${QAAP_GITHUB_API_PATH}/repositories/:owner/:repo`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleDeleteGithubRepository(req, res)));
        app.delete(`${QAAP_GITHUB_API_PATH}/worktrees/:slug`, (req, res) => this.handleRemoveWorktreeProject(req, res));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubPullRequests(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests/search`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleSearchGithubPullRequests(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests/detail`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubPullRequestDetail(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests/files`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubPullRequestDetail(req, res, true)));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests/by-branch`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubPullRequestByBranch(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/pull-requests/repository`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubRepositoryPullRequests(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/pull-requests/merge`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleMergeGithubPullRequest(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/pull-requests/write`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleWriteGithubPullRequest(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/actions/job-log`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubActionsJobLog(req, res)));
        app.post(`${QAAP_GITHUB_API_PATH}/actions/rerun-failed`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleRerunGithubActionsFailedJobs(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/issues`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleSearchGithubIssues(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/issues/detail`, QaapAsyncRoute.wrap('qaap-github-oauth', (req, res) => this.handleGithubIssueDetail(req, res)));
        app.get(`${QAAP_GITHUB_API_PATH}/project-sessions`, (req, res) => this.handleProjectSessions(req, res));
        app.post(`${QAAP_GITHUB_API_PATH}/project-sessions`, (req, res) => this.handleUpsertProjectSession(req, res));
    }

    protected handleProjectSessions(req: Request, res: Response): void {
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const login = this.auth.resolveUserLogin(auth);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const removedProjects = this.projectSessions.listRemovedRepositories(login);
        this.forgetRemovedRepositories(login, removedProjects);
        res.json({
            sessions: this.mergeOnDiskGithubSessions(login, this.projectSessions.listForUser(login))
                .map(session => this.enrichSessionWithWorkspaceUri(login, session)),
            removedProjects,
        });
    }

    /**
     * Lazy migration: removals recorded before the delete also forgot path-keyed state (conversations,
     * terminal sessions, recent workspaces, task worktrees) still have that state. Forget it in the
     * background the first time this process lists such a project.
     */
    protected forgetRemovedRepositories(login: string, identities: readonly string[]): void {
        for (const identity of identities) {
            // `worktree:` removals hide one task card; its source clone is not removed.
            if (!identity.startsWith('github:') || this.forgottenRemovals.has(`${login}\0${identity}`)) {
                continue;
            }
            const [owner, repo] = identity.slice('github:'.length).split('/');
            if (owner && repo) {
                this.forgetRemovedRepository(login, owner, repo).catch(err =>
                    console.warn('[qaap-oauth] Failed to forget removed repository state:', identity, err instanceof Error ? err.message : String(err)));
            }
        }
    }

    /**
     * Everything but the project session store that still points at a removed clone: higher-layer state
     * via {@link QaapRepositoryRemovalContribution} and the task worktrees checked out from it, each on its
     * own. A contribution can wait minutes (the conversation store restores first after a restart), and the
     * worktrees used to wait for it. A failed step leaves the removal to be forgotten again on the next listing.
     */
    protected async forgetRemovedRepository(login: string, owner: string, repo: string): Promise<void> {
        const userReposRoot = resolveUserReposRoot(this.reposRoot, login);
        const identity = `github:${owner}/${repo}`.toLowerCase();
        const forgottenKey = `${login}\0${identity}`;
        this.forgottenRemovals.add(forgottenKey);
        let failed = false;
        const step = (description: string, work: () => Promise<unknown>): Promise<void> => work().then(() => undefined, err => {
            failed = true;
            console.warn(`[qaap-oauth] ${description}:`, identity, err instanceof Error ? err.message : String(err));
        });
        let worktreePaths: string[] = [];
        await step('Failed to list the worktrees of a removed repository', async () => {
            worktreePaths = await this.listRepositoryWorktrees(login, identity, userReposRoot);
        });
        const removal: QaapRepositoryRemoval = {
            login,
            identity,
            clonePath: resolveRepositoryWorkspacePath(this.reposRoot, login, owner, repo),
            userReposRoot,
            worktreePaths,
        };
        await Promise.all([
            ...(this.removalContributions?.getContributions() ?? [])
                .map(contribution => step('A removal contribution failed', () => contribution.onRepositoryRemoved(removal))),
            ...worktreePaths.map(worktreePath => step('Failed to remove the worktree of a removed repository', async () => {
                if (!await this.removeRepositoryWorktree(worktreePath)) {
                    this.removeRepositoryWorktreeAsAgent(worktreePath).catch(err =>
                        console.warn('[qaap-oauth] Failed to remove the worktree of a removed repository:', worktreePath, err instanceof Error ? err.message : String(err)));
                }
            })),
        ]);
        if (failed) {
            this.forgottenRemovals.delete(forgottenKey);
        }
    }

    /** The user's task worktrees whose `.git` file (`gitdir: <clone>/.git/worktrees/<id>`) points into the clone. */
    protected async listRepositoryWorktrees(login: string, identity: string, userReposRoot: string): Promise<string[]> {
        const worktrees: string[] = [];
        for (const root of this.worktreesRoots) {
            const tenantRoot = path.join(root, safeUserIdSegment(login) || '__anonymous__');
            let entries: string[];
            try {
                // Never follow a tenant directory an agent replaced with a symlink.
                if (!(await fs.lstat(tenantRoot)).isDirectory()) {
                    continue;
                }
                entries = await fs.readdir(tenantRoot);
            } catch {
                continue;
            }
            for (const entry of entries.filter(name => !name.startsWith('.'))) {
                const worktreePath = path.join(tenantRoot, entry);
                const source = await this.readWorktreeSourceRepository(worktreePath);
                if (source && qaapProjectRemovalIdentity(source, userReposRoot) === identity) {
                    worktrees.push(worktreePath);
                }
            }
        }
        return worktrees;
    }

    /** Clone a linked worktree was added from, read from its `.git` file; the clone itself may be gone. */
    protected async readWorktreeSourceRepository(worktreePath: string): Promise<string | undefined> {
        return QaapLinkedWorktree.readSource(worktreePath);
    }

    /**
     * `git worktree remove`/`prune` need the clone, which is gone: delete the checkout directly. Resolves
     * false when files this uid cannot delete (written by the agent) keep it in place.
     */
    protected async removeRepositoryWorktree(worktreePath: string): Promise<boolean> {
        await fs.rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
        if (await this.pathExists(worktreePath)) {
            return false;
        }
        this.worktreeRegistry?.unregister(worktreePath);
        return true;
    }

    /** Same agent-identity delete {@link purgeRepositoryTrash} uses. */
    protected async removeRepositoryWorktreeAsAgent(worktreePath: string): Promise<void> {
        await this.removeAsRepositoryAgent(path.dirname(worktreePath), path.basename(worktreePath));
        if (!await this.pathExists(worktreePath)) {
            this.worktreeRegistry?.unregister(worktreePath);
        }
    }

    /**
     * Attach the owner's on-disk clone path (as a `file:` URI) to a `github:` session when the
     * repository is actually cloned. Derived at read time from the session owner + repoKey — never
     * persisted, so it can neither go stale nor leak across users. Hub entries need it because on
     * hosted deployments the open workspace is the multi-repo container, which is unusable as a
     * project path; without this the client had to re-derive the path from its own conversations.
     */
    protected enrichSessionWithWorkspaceUri(
        login: string,
        session: QaapProjectSessionSummary,
    ): QaapProjectSessionSummary {
        if (session.workspaceUri || !session.repoKey.startsWith('github:')) {
            return session;
        }
        const [owner, name] = session.repoKey.slice('github:'.length).split('/');
        if (!owner || !name) {
            return session;
        }
        const target = resolveRepositoryWorkspacePath(this.reposRoot, login, owner, name);
        if (!existsSync(target)) {
            return session; // not cloned yet — the client's prepare/clone flow handles it
        }
        return { ...session, workspaceUri: FileUri.create(target).toString() };
    }

    /**
     * Skip-auth (`_dev`) and authenticated clones live on disk even when the in-memory session
     * store was never upserted (API clone, restarted process, empty skip-auth GET). Hub entries
     * need those paths or the developer cannot switch to a cloned repository.
     */
    protected listOnDiskGithubCloneSessions(login: string): QaapProjectSessionSummary[] {
        const userRoot = resolveUserReposRoot(this.reposRoot, login);
        if (!existsSync(userRoot)) {
            return [];
        }
        let owners: Array<{ readonly name: string; isDirectory(): boolean }>;
        try {
            owners = readdirSync(userRoot, { withFileTypes: true });
        } catch {
            return [];
        }
        const sessions: QaapProjectSessionSummary[] = [];
        for (const ownerEnt of owners) {
            if (!ownerEnt.isDirectory() || ownerEnt.name.startsWith('.')) {
                continue;
            }
            const ownerDir = path.join(userRoot, ownerEnt.name);
            let repos: Array<{ readonly name: string; isDirectory(): boolean }>;
            try {
                repos = readdirSync(ownerDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const repoEnt of repos) {
                if (!repoEnt.isDirectory() || repoEnt.name.startsWith('.')) {
                    continue;
                }
                const target = path.join(ownerDir, repoEnt.name);
                // A clone has a `.git` DIRECTORY. A `.git` file is a linked worktree (e.g. VS Code's "Git: Create
                // Worktree" next to the clone): it belongs to its source clone's project, never a project of its own.
                if (QaapLinkedWorktree.gitEntryKindSync(target) !== 'directory') {
                    continue;
                }
                sessions.push({
                    repoKey: `github:${ownerEnt.name}/${repoEnt.name}`,
                    branch: 'main',
                });
            }
        }
        return sessions;
    }

    protected mergeOnDiskGithubSessions(
        login: string,
        stored: readonly QaapProjectSessionSummary[],
    ): QaapProjectSessionSummary[] {
        // Rows recorded for a folder that is no clone (an IDE-made linked worktree, a `{repo}.worktrees` container)
        // before the hub knew better: one repository = one card, so they are not listed.
        const byKey = new Map(stored
            .filter(session => !this.isNonCloneRepositoryFolder(login, session.repoKey))
            .map(session => [session.repoKey, session]));
        for (const disk of this.listOnDiskGithubCloneSessions(login)) {
            if (!byKey.has(disk.repoKey) && !this.projectSessions.isRepositoryRemoved(login, disk.repoKey)) {
                byKey.set(disk.repoKey, disk);
            }
        }
        return [...byKey.values()];
    }

    /**
     * True when `repoKey` (`github:owner/name`) names a folder of the user's repos root that exists but is no clone:
     * a linked worktree (`.git` is a file, e.g. VS Code's "Git: Create Worktree" made it next to the clone) or VS
     * Code's `{repo}.worktrees` container (no `.git` directory). Such a folder belongs to its source clone's card.
     * A folder that does not exist yet (a clone still to come) is never refused here.
     */
    protected isNonCloneRepositoryFolder(login: string, repoKey: string): boolean {
        if (!repoKey.startsWith('github:')) {
            return false;
        }
        const [owner, name] = repoKey.slice('github:'.length).split('/');
        if (!owner || !name) {
            return false;
        }
        let target: string;
        try {
            target = resolveRepositoryWorkspacePath(this.reposRoot, login, owner, name);
        } catch {
            return false;
        }
        const kind = QaapLinkedWorktree.gitEntryKindSync(target);
        if (kind === 'file') {
            return true;
        }
        return kind !== 'directory' && !!qaapWorktreesContainerSourceName(name) && existsSync(target);
    }

    protected rememberGithubCloneSession(
        userLogin: string,
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name' | 'fullName' | 'defaultBranch'>,
    ): void {
        const fullName = repository.fullName?.trim() || `${repository.owner}/${repository.name}`;
        // Only reached after a clone/fetch the user asked for, so a removed project is welcome back.
        this.projectSessions.clearRepositoryRemoved(userLogin, `github:${fullName}`);
        this.projectSessions.upsertForUser(userLogin, {
            repoKey: `github:${fullName}`,
            branch: repository.defaultBranch,
        });
    }

    protected handleUpsertProjectSession(req: Request, res: Response): void {
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const login = this.auth.resolveUserLogin(auth);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const body = (req.body ?? {}) as Partial<QaapProjectSessionUpsertRequest>;
        if (!body.repoKey || typeof body.repoKey !== 'string') {
            res.status(400).json({ error: 'repoKey is required' });
            return;
        }
        if (this.projectSessions.isRepositoryRemoved(login, body.repoKey)) {
            // Late hub traffic for a project the user removed (bootstrap phase, preview URL, chat sync)
            // must not list it again.
            res.json({ session: undefined });
            return;
        }
        if (this.isNonCloneRepositoryFolder(login, body.repoKey)) {
            // A workspace open on a linked worktree is a session of its source clone, never a card of its own.
            res.json({ session: undefined });
            return;
        }
        const session = this.projectSessions.upsertForUser(login, {
            repoKey: body.repoKey,
            branch: body.branch,
            tokens: body.tokens,
            cost: body.cost,
            agentState: body.agentState,
            lastTask: body.lastTask,
            previewUrl: body.previewUrl,
            bootstrapPhase: body.bootstrapPhase,
        });
        res.json({ session });
    }

    protected handleOAuthStart(req: Request, res: Response): void {
        const config = readQaapGithubOAuthConfig();
        if (!config) {
            console.error('[qaap-oauth] GitHub OAuth is not configured (QAAP_GITHUB_CLIENT_ID, QAAP_GITHUB_CLIENT_SECRET, QAAP_OAUTH_PUBLIC_URL).');
            this.redirectOAuthNotConfigured(req, res);
            return;
        }
        // The desktop link page sends a signed-out user here and asks to come back (only to itself, see
        // `sanitizeQaapOAuthReturnTo`). Kept in a short-lived cookie scoped to the OAuth paths.
        const returnTo = sanitizeQaapOAuthReturnTo(req.query?.return_to);
        // The state is bound to this browser by a cookie, and GitHub sends the browser back to the public host: a
        // sign-in started on another host (an alias, 127.0.0.1 vs localhost) first moves to the public host so the
        // cookie lands where the callback can read it. `canonical=1` stops a proxy that rewrites Host from looping.
        const requestHost = typeof req.headers?.host === 'string' ? req.headers.host.toLowerCase() : undefined;
        if (requestHost && requestHost !== new URL(config.publicUrl).host.toLowerCase() && req.query?.canonical !== '1') {
            const canonical = new URL(`${config.publicUrl}${QAAP_GITHUB_OAUTH_START_PATH}`);
            canonical.searchParams.set('canonical', '1');
            if (returnTo) {
                canonical.searchParams.set('return_to', returnTo);
            }
            res.redirect(302, canonical.toString());
            return;
        }
        const state = this.sessions.createOAuthState();
        const cookies = [QaapOAuthStateBinding.setCookie(state, this.isSecurePublicUrl(config.publicUrl))];
        if (returnTo) {
            cookies.push(`${QAAP_OAUTH_RETURN_TO_COOKIE}=${encodeURIComponent(returnTo)}; ${this.oauthReturnToCookieFlags()}; Max-Age=600`);
        }
        res.setHeader('Set-Cookie', cookies);
        const authorizeUrl = new URL(GITHUB_AUTHORIZE_URL);
        authorizeUrl.searchParams.set('client_id', config.clientId);
        authorizeUrl.searchParams.set('redirect_uri', config.callbackUrl);
        authorizeUrl.searchParams.set('scope', GITHUB_OAUTH_SCOPE);
        authorizeUrl.searchParams.set('state', state);
        res.redirect(302, authorizeUrl.toString());
    }

    protected async handleOAuthCallback(req: Request, res: Response): Promise<void> {
        const config = readQaapGithubOAuthConfig();
        if (!config) {
            console.error('[qaap-oauth] Callback hit but GitHub OAuth is not configured.');
            this.redirectOAuthNotConfigured(req, res);
            return;
        }
        const error = typeof req.query.error === 'string' ? req.query.error : undefined;
        const errorDescription = typeof req.query.error_description === 'string' ? req.query.error_description : undefined;
        if (error) {
            console.error('[qaap-oauth] GitHub returned error on callback:', error, errorDescription ?? '');
            this.redirectAfterOAuth(res, config.publicUrl, false, error === 'access_denied' ? 'access_denied' : 'github_error');
            return;
        }
        const code = typeof req.query.code === 'string' ? req.query.code : undefined;
        const state = typeof req.query.state === 'string' ? req.query.state : undefined;
        if (!code) {
            console.error('[qaap-oauth] Callback missing "code" query parameter');
            this.redirectAfterOAuth(res, config.publicUrl, false, 'missing_code');
            return;
        }
        const secure = this.isSecurePublicUrl(config.publicUrl);
        if (!QaapOAuthStateBinding.matches(req.headers?.cookie, state, secure)) {
            // Login CSRF: a callback URL with someone else's code and state, opened in this browser. The state is left
            // alone (the browser that owns it can still finish), and the user sees the ordinary "try again".
            console.error('[qaap-oauth] OAuth state is not bound to this browser (missing or mismatched state cookie).');
            this.auth?.logSecurityEvent('oauth_state_unbound', { hasStateCookie: !!req.headers?.cookie?.includes(QaapOAuthStateBinding.cookieName(secure)) });
            this.redirectAfterOAuth(res, config.publicUrl, false, 'state_lost');
            return;
        }
        if (!this.sessions.consumeOAuthState(state)) {
            // The browser can deliver the same callback twice (a service-worker navigation preload
            // plus the real navigation). The first request consumed the state; answer the
            // duplicate with that sign-in's session instead of a "state lost" error.
            const duplicate = state ? this.oauthCallbacksInFlight().get(state) : undefined;
            const duplicateSessionId = duplicate ? await duplicate : undefined;
            if (duplicateSessionId) {
                this.setSessionCookie(res, duplicateSessionId);
                this.appendSetCookie(res, QaapOAuthStateBinding.clearCookie(secure));
                this.redirectAfterOAuth(res, config.publicUrl, true);
                return;
            }
            console.error('[qaap-oauth] OAuth state is unknown or expired (backend likely restarted between /start and /callback).');
            this.redirectAfterOAuth(res, config.publicUrl, false, 'state_lost');
            return;
        }
        const signIn = (async (): Promise<string | undefined> => {
            try {
                const accessToken = await exchangeGithubCode(config, code);
                return await this.createGithubSession(req, accessToken);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                console.error('[qaap-oauth] Token exchange or user fetch failed:', message);
                return undefined;
            }
        })();
        if (state) {
            const inFlight = this.oauthCallbacksInFlight();
            inFlight.set(state, signIn);
            setTimeout(() => inFlight.delete(state), QAAP_OAUTH_DUPLICATE_CALLBACK_WINDOW_MS).unref?.();
        }
        const sessionId = await signIn;
        if (sessionId) {
            this.setSessionCookie(res, sessionId);
            this.appendSetCookie(res, QaapOAuthStateBinding.clearCookie(secure));
            const returnTo = this.readOAuthReturnTo(req);
            if (returnTo) {
                this.appendSetCookie(res, `${QAAP_OAUTH_RETURN_TO_COOKIE}=; ${this.oauthReturnToCookieFlags()}; Max-Age=0`);
                res.redirect(302, `${config.publicUrl}${returnTo}`);
                return;
            }
            this.redirectAfterOAuth(res, config.publicUrl, true);
        } else {
            this.redirectAfterOAuth(res, config.publicUrl, false, 'exchange_failed');
        }
    }

    /**
     * Turns a GitHub access token into this browser's session: looks up the user, ends the browser's
     * previous session and stores the token server-side. Shared by the web OAuth callback and the
     * desktop device flow, so both store the same record. The caller sets the cookie.
     */
    protected async createGithubSession(req: Request, accessToken: string): Promise<string> {
        const user = await fetchGithubUser(accessToken);
        const previousSessionId = this.auth.resolveSessionId(req);
        if (previousSessionId) {
            this.endSession(previousSessionId);
        }
        githubRepositoryListCache.clear();
        const sessionId = this.sessions.createSession({ accessToken, user });
        console.info('[qaap-oauth] GitHub sign-in OK for user', user.login);
        return sessionId;
    }

    /** Desktop device flow: asks GitHub for a user code and keeps the device code in this process only. */
    protected async handleDeviceStart(req: Request, res: Response): Promise<void> {
        if (!this.isDesktopDeviceRequestAllowed(req, res)) {
            return;
        }
        const config = readQaapGithubDeviceFlowConfig();
        if (!config) {
            res.status(503).json({ code: 'github_sign_in_not_configured', error: "GitHub sign-in isn't configured: set QAAP_GITHUB_CLIENT_ID" });
            return;
        }
        try {
            res.json(await this.deviceFlows.start(config.clientId));
        } catch (err) {
            res.status(502).json({ code: 'github_device_failed', error: this.deviceFlowErrorMessage(err) });
        }
    }

    /**
     * Desktop device flow: one poll of the flow the browser holds. The access token is stored as a
     * server-side session and the browser only receives the same HttpOnly cookie as web sign-in.
     */
    protected async handleDevicePoll(req: Request, res: Response): Promise<void> {
        if (!this.isDesktopDeviceRequestAllowed(req, res)) {
            return;
        }
        const body = (req.body ?? {}) as { flowId?: unknown };
        const flowId = typeof body.flowId === 'string' ? body.flowId : '';
        if (!flowId) {
            res.status(400).json({ code: 'github_device_bad_request', error: 'flowId is required' });
            return;
        }
        let result: Awaited<ReturnType<QaapGithubDeviceFlows['poll']>>;
        try {
            result = await this.deviceFlows.poll(flowId);
        } catch (err) {
            res.status(502).json({ code: 'github_device_failed', error: this.deviceFlowErrorMessage(err) });
            return;
        }
        if (result.status !== 'complete') {
            res.json(result.status === 'pending' ? { status: 'pending', interval: result.interval } : { status: result.status });
            return;
        }
        let sessionId: string;
        try {
            sessionId = await this.createGithubSession(req, result.accessToken);
        } catch {
            res.status(502).json({ code: 'github_device_failed', error: 'GitHub user lookup failed' });
            return;
        }
        this.desktopCredential?.setSignedOut(false);
        this.setSessionCookie(res, sessionId);
        const user = this.sessions.getSession(sessionId)?.user;
        res.json({ status: 'complete', user: user ? { login: user.login, name: user.name, avatarUrl: user.avatarUrl } : undefined });
    }

    /** Device routes exist only in the desktop runtime and refuse cross-site requests (a login CSRF). */
    protected isDesktopDeviceRequestAllowed(req: Request, res: Response): boolean {
        if (!isQaapDesktopRuntime()) {
            res.status(404).json({ error: 'Not found' });
            return false;
        }
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        let originHost: string | undefined;
        try {
            originHost = origin ? new URL(origin).host : undefined;
        } catch {
            originHost = undefined;
        }
        const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
        if (req.headers['sec-fetch-site'] === 'cross-site' || (origin && originHost !== host)) {
            res.status(403).json({ error: 'Cross-origin request refused' });
            return false;
        }
        return true;
    }

    protected deviceFlowErrorMessage(err: unknown): string {
        return err instanceof QaapGithubDeviceFlowError ? err.message : 'GitHub sign-in could not be completed.';
    }

    /** Pending device flows of this backend process. Never sent to the browser. */
    protected readonly deviceFlows = new QaapGithubDeviceFlows();

    /** Sign-ins by OAuth state, kept briefly so a duplicate callback reuses the first one's session. */
    protected oauthCallbacksInFlight(): Map<string, Promise<string | undefined>> {
        const self = this as unknown as { oauthCallbacks?: Map<string, Promise<string | undefined>> };
        return self.oauthCallbacks ??= new Map();
    }

    protected handleHealth(req: Request, res: Response): void {
        // Readiness for the deploy/outage probes and the client's "Updating" banner: only the lifecycle
        // state counts, never the dependency checks (those stay on the default response).
        if (req.query?.probe === 'ready') {
            const state = this.lifecycle?.state ?? 'serving';
            if (state === 'serving') {
                res.status(200).json({ ok: true, state, build: process.env.QAAP_BUILD_SHA });
            } else {
                res.setHeader('Retry-After', '2');
                res.status(503).json({ ok: false, state, build: process.env.QAAP_BUILD_SHA });
            }
            return;
        }
        const readiness = evaluateQaapProductionAuthReadiness();
        const payload = buildQaapLaunchHealthPayload(readiness, {
            skipAuth: this.auth.isSkipAuthEnabled(),
            build: process.env.QAAP_BUILD_SHA,
            signedIn: this.auth.authenticate(req).kind !== 'unauthorized',
        });
        // The orchestrator wakes tenant backends with the liveness probe: a storage problem must
        // not lock a tenant out of the IDE. Everything else (Docker HEALTHCHECK, smoke, deploy
        // gates) gets a 503 while a dependency is unhealthy.
        if (req.query?.probe === 'liveness') {
            res.json(payload);
            return;
        }
        const checks: Record<string, QaapHealthCheckResult> = {};
        for (const contribution of this.healthChecks?.getContributions() ?? []) {
            try {
                checks[contribution.id] = contribution.check();
            } catch (error) {
                // The endpoint is public: keep exception text (paths, driver errors) in the server log.
                console.warn(`[qaap-oauth] Health check "${contribution.id}" threw:`, error instanceof Error ? error.message : String(error));
                checks[contribution.id] = { healthy: false };
            }
        }
        const healthy = Object.values(checks).every(check => check.healthy);
        res.status(healthy ? 200 : 503).json({ ...payload, ok: healthy, checks });
    }

    protected handleAuthConfig(req: Request, res: Response): void {
        const build = process.env.QAAP_BUILD_SHA?.trim();
        const readiness = evaluateQaapProductionAuthReadiness();
        const betaAccess = new QaapBetaAccessPolicy();
        // Anonymous callers (the public login gate) get the gate's flags only; operator detail
        // (agent uid, isolation mode, default harness) is for signed-in callers.
        const signedIn = this.auth.authenticate(req).kind !== 'unauthorized';
        res.json({
            betaAccessRequired: betaAccess.isRequired(),
            betaAccessConfigured: betaAccess.isConfigured(),
            githubOAuth: readiness.oauthConfigured,
            ...(isQaapDesktopRuntime() && readQaapGithubDeviceFlowConfig() ? { githubDeviceSignIn: true } : {}),
            skipAuth: this.auth.isSkipAuthEnabled(),
            productionRuntime: readiness.productionRuntime,
            oauthConfigured: readiness.oauthConfigured,
            agentUidPerUser: readiness.agentUidPerUser,
            backendIsolationReady: readiness.backendIsolationReady,
            ...(signedIn ? {
                // The configured default harness for new composers and routines (QAAP_DEFAULT_AGENT_ID); omitted when unset (first available harness).
                defaultAgentId: readBackendDefaultAgentId(),
                backendIsolationMode: readiness.backendIsolationMode,
                ...(process.env.QAAP_AGENT_UID?.trim() ? { agentUid: process.env.QAAP_AGENT_UID.trim() } : {}),
            } : {}),
            // Deployed-build identity (short git SHA, baked into the image at build time).
            // Public by design: the repo is public, and this is the one signal that ends
            // "which build am I actually on?" during deploys — the post-deploy gate asserts
            // it matches the pushed commit.
            ...(build ? { build } : {}),
            // QAAP_MOBILE_ENTRY: the login gate may boot bundle-mobile.js (absent while off).
            ...qaapMobileEntryProbeFields(),
        });
    }

    /**
     * `auth`, or, for a skip-auth request on the desktop app, an authenticated context over the user's own
     * GitHub credential (see {@link QaapGithubDesktopCredentialSession}). The login stays the skip-auth one,
     * so workspace paths do not move; only the GitHub token and user change. Any other backend gets `auth`.
     */
    protected async withDesktopGithubCredential(auth: QaapGithubAuthContext): Promise<QaapGithubAuthContext> {
        if (auth.kind !== 'skip' || !this.desktopCredential) {
            return auth;
        }
        const session = await this.desktopCredential.resolve(auth);
        if (!session) {
            return auth;
        }
        return {
            kind: 'authenticated',
            session: { accessToken: session.accessToken, user: session.user },
            sessionId: QAAP_DESKTOP_CREDENTIAL_SESSION_ID,
            userLogin: auth.userLogin,
        };
    }

    /** {@link QaapGithubAuthGuard.authenticate} plus {@link withDesktopGithubCredential}. */
    protected async authenticateGithub(req: Request): Promise<QaapGithubAuthContext> {
        return this.withDesktopGithubCredential(this.auth.authenticate(req));
    }

    /** GitHub answered 401 for a desktop credential: forget it so the next request reads the current one. */
    protected reportDesktopCredentialRejected(auth: QaapGithubAuthContext): boolean {
        if (auth.kind !== 'authenticated' || auth.sessionId !== QAAP_DESKTOP_CREDENTIAL_SESSION_ID) {
            return false;
        }
        this.desktopCredential?.reportRejected(auth.session.accessToken);
        return true;
    }

    /**
     * GitHub refused the stored token (401) during an import. Answers the same 401 `session_expired` shape the
     * repository list uses, never the generic 502, so the client offers "sign in with GitHub again". A desktop's
     * own credential answers `github_sign_in_required` instead. True when it answered.
     */
    protected respondGithubTokenRejected(err: unknown, auth: QaapGithubAuthContext, res: Response): boolean {
        if (!isGithubUnauthorizedError(err)) {
            return false;
        }
        const code = this.reportDesktopCredentialRejected(auth) ? 'github_sign_in_required' : 'session_expired';
        res.status(401).json({
            repositories: [],
            signedIn: false,
            code,
            error: code === 'session_expired' ? 'GitHub session expired' : 'GitHub sign-in required',
        });
        return true;
    }

    /** The background-job form of {@link respondGithubTokenRejected}: a failed job whose `errorCode` the client reads. */
    protected githubTokenRejectedJobError(err: unknown, auth: QaapGithubAuthContext): QaapGithubWorkspaceJobError | undefined {
        if (!isGithubUnauthorizedError(err)) {
            return undefined;
        }
        if (this.reportDesktopCredentialRejected(auth)) {
            return new QaapGithubWorkspaceJobError(importSignInRequiredMessage(), 'github_sign_in_required');
        }
        return new QaapGithubWorkspaceJobError(
            nls.localize('theia/qaap/githubImport/sessionExpired', 'Your GitHub session expired. Sign in with GitHub again.'),
            'session_expired',
        );
    }

    protected handleAuthSession(req: Request, res: Response): void {
        // Use the same authentication boundary as every protected endpoint. In a tenant
        // backend this also validates the short-lived control-plane assertion; consulting only
        // the shared session store would make a correctly proxied tenant appear signed out.
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'authenticated') {
            // Never include the session id: the HttpOnly cookie is the only credential,
            // and echoing the id here would hand it to any XSS.
            // The numeric GitHub id is server-side identity (SSH key binding); no client reads it.
            const { githubId: _githubId, ...user } = auth.session.user;
            res.json({
                signedIn: true,
                user,
                ...qaapMobileEntryProbeFields(),
            });
            return;
        }
        if (auth.kind === 'skip') {
            if (this.desktopCredential?.isEnabled()) {
                // The user stays the skip-auth one (client state is keyed by it); the credential says GitHub is connected.
                this.desktopCredential.describe(auth)
                    .catch(() => undefined)
                    .then(githubCredential => res.json({
                        signedIn: true,
                        user: buildSkipAuthDevUser(),
                        ...(githubCredential ? { githubCredential } : {}),
                        ...qaapMobileEntryProbeFields(),
                    }));
                return;
            }
            res.json({ signedIn: true, user: buildSkipAuthDevUser(), ...qaapMobileEntryProbeFields() });
            return;
        }
        res.json({ signedIn: false });
    }

    protected handleSignOut(req: Request, res: Response): void {
        this.endSession(this.auth.resolveSessionId(req));
        this.desktopCredential?.setSignedOut(true);
        githubRepositoryListCache.clear();
        this.clearSessionCookie(res);
        res.json({ ok: true });
    }

    /** Deletes a GitHub session and the personal API tokens acting for it. */
    protected endSession(sessionId: string | undefined): void {
        const login = sessionId ? this.sessions.getSession(sessionId)?.user.login : undefined;
        this.sessions.deleteSession(sessionId);
        githubRepositoryListCache.clear();
        const revoked = this.apiTokens?.revokeForSession(sessionId) ?? 0;
        if (revoked > 0) {
            this.auth.logSecurityEvent('api_token_revoke', { userLogin: login, count: revoked, reason: 'sign_out' });
        }
    }

    /**
     * Background Work Hub probes pass `?softAuth=1` so an expired or missing upstream GitHub token
     * answers HTTP 200 with `signedIn: false` (plus the structured `code`), keeping the browser
     * console free of noisy red 401 entries while preserving strict 401 responses for direct API callers.
     */
    protected isSoftAuthQuery(req: Request): boolean {
        return req.query?.softAuth === '1';
    }

    protected async handleGithubRepositories(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const softAuth = this.isSoftAuthQuery(req);
        if (auth.kind === 'skip') {
            if (isQaapDesktopRuntime()) {
                res.status(softAuth ? 200 : 401).json({
                    repositories: [],
                    signedIn: false,
                    code: 'github_sign_in_required',
                    error: 'GitHub sign-in required',
                });
                return;
            }
            res.json({ repositories: [] });
            return;
        }
        const stored = auth.session;
        try {
            const repositories = await listGithubRepositories(stored.accessToken);
            res.json({ repositories });
        } catch (err) {
            // A GitHub 401 means the stored token was revoked/expired. Return 401 (or 200 signedIn:false
            // when the client opted into softAuth) instead of a generic 502 so the client backs off and
            // offers GitHub sign-in instead of getting stuck on "could not load repositories". (ONB-5)
            if ((err as { status?: number }).status === 401) {
                if (this.reportDesktopCredentialRejected(auth)) {
                    // The user's own credential expired (gh auth logout, revoked token): offer the sign-in.
                    res.status(softAuth ? 200 : 401).json({
                        repositories: [],
                        signedIn: false,
                        code: 'github_sign_in_required',
                        error: 'GitHub sign-in required',
                    });
                    return;
                }
                res.status(softAuth ? 200 : 401).json({
                    repositories: [],
                    signedIn: false,
                    code: 'session_expired',
                    error: 'GitHub session expired',
                });
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to load repositories';
            res.status(502).json({ error: message });
        }
    }

    protected async handleGithubPullRequests(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in', signedIn: false, pullRequests: [] });
            return;
        }
        if (auth.kind === 'skip') {
            res.json({ pullRequests: [], signedIn: false });
            return;
        }
        const softAuth = this.isSoftAuthQuery(req);
        const stored = auth.session;
        try {
            const hubRepositories = await this.filterAccessibleRepositories(
                stored.accessToken,
                this.parseGithubReposQuery(req.query.repos),
            );
            const repository = hubRepositories.length > 0
                ? undefined
                : await this.getCurrentWorkspaceRepository(stored.accessToken, auth.userLogin);
            const scanTargets = hubRepositories.length > 0
                ? hubRepositories
                : (repository ? [repository] : []);
            const pullRequests = scanTargets.length > 0
                ? await fetchGithubPullRequests(stored.accessToken, scanTargets)
                : [];
            res.json({ pullRequests, currentRepository: repository, signedIn: true });
        } catch (err) {
            // A GitHub 401 means the stored token expired or was revoked: answer 401 (or 200 signedIn:false
            // for softAuth) so the client backs off instead of retrying a "502".
            if ((err as { status?: number }).status === 401) {
                const code = this.reportDesktopCredentialRejected(auth) ? 'github_sign_in_required' : 'session_expired';
                res.status(softAuth ? 200 : 401).json({ error: 'GitHub session expired', code, signedIn: false, pullRequests: [] });
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to load pull requests';
            res.status(502).json({ error: message, signedIn: true, pullRequests: [] });
        }
    }

    /**
     * All pull requests (open, merged, closed) across the user's repositories, organizations and
     * involvement, paged via GitHub search. `state=all|open|merged|closed`, `page` is 1-based,
     * `view=all|reviewing|created` scopes the tab; `repos=owner/name,...` adds Work Hub project
     * repositories to the all view, and `force=1` skips the fresh cache.
     */
    protected async handleSearchGithubPullRequests(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in', signedIn: false, pullRequests: [], page: 1, hasMore: false });
            return;
        }
        if (auth.kind === 'skip') {
            // Local dev without GitHub auth: nothing to search, but not a sign-in prompt either.
            res.json({ pullRequests: [], page: 1, hasMore: false, signedIn: true });
            return;
        }
        const softAuth = this.isSoftAuthQuery(req);
        const stored = auth.session;
        const page = Number.parseInt(typeof req.query.page === 'string' ? req.query.page : '1', 10);
        try {
            const response = await this.pullRequestSearch.search({
                accessToken: stored.accessToken,
                login: stored.user.login,
                state: parseGithubPullRequestStateFilter(req.query.state),
                view: parseGithubPullRequestViewFilter(req.query.view),
                page: Number.isInteger(page) && page > 0 ? page : 1,
                repositories: this.parseGithubReposQuery(req.query.repos).map(repo => repo.fullName),
                force: req.query.force === '1',
            });
            if (response.rateLimited && response.pullRequests.length === 0) {
                res.status(429).json({ ...response, error: 'GitHub search rate limit reached. Try again in a minute.' });
                return;
            }
            res.json(response);
        } catch (err) {
            if ((err as { status?: number }).status === 401) {
                const code = this.reportDesktopCredentialRejected(auth) ? 'github_sign_in_required' : 'session_expired';
                res.status(softAuth ? 200 : 401).json({
                    error: 'GitHub session expired',
                    code,
                    signedIn: false,
                    pullRequests: [],
                    page: 1,
                    hasMore: false,
                });
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to search pull requests';
            res.status(502).json({ error: message, signedIn: true, pullRequests: [], page: 1, hasMore: false });
        }
    }

    /** Full detail (branches, stats, checks) of a pull request, or with `files` every changed file with its diff. */
    protected async handleGithubPullRequestDetail(req: Request, res: Response, files = false): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const segment = (value: unknown): string | undefined => {
            try {
                return this.cleanGithubPathSegment(typeof value === 'string' ? value : undefined);
            } catch {
                return undefined;
            }
        };
        const owner = segment(req.query.owner);
        const repo = segment(req.query.repo);
        const number = Number(req.query.number);
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) {
            res.status(400).json({ error: 'Invalid pull request' });
            return;
        }
        try {
            if (files) {
                res.json(await fetchGithubPullRequestDiff(auth.session.accessToken, owner, repo, number));
                return;
            }
            const pullRequest = await fetchGithubPullRequestDetail(auth.session.accessToken, owner, repo, number);
            res.json({ pullRequest });
        } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 401) {
                this.reportDesktopCredentialRejected(auth);
                res.status(401).json({ error: 'GitHub session expired', signedIn: false });
                return;
            }
            res.status(status === 404 ? 404 : 502).json({ error: err instanceof Error ? err.message : 'Failed to load pull request' });
        }
    }

    /**
     * The last lines of one GitHub Actions job log, ANSI-free and size-capped. A read: the user's own token
     * reads it, so GitHub decides which logs they may see (as for the pull request detail).
     */
    protected async handleGithubActionsJobLog(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: nls.localize('qaap/githubActions/notSignedIn', 'Not signed in') });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: nls.localize('qaap/githubActions/signInRequired', 'GitHub sign-in required') });
            return;
        }
        const owner = this.cleanGithubPathSegment(typeof req.query.owner === 'string' ? req.query.owner : undefined);
        const repo = this.cleanGithubPathSegment(typeof req.query.repo === 'string' ? req.query.repo : undefined);
        const jobId = Number(req.query.jobId);
        if (!owner || !repo || !Number.isSafeInteger(jobId) || jobId <= 0) {
            res.status(400).json({ error: nls.localize('qaap/githubActions/invalidJob', 'Invalid job') });
            return;
        }
        try {
            const download = await fetchGithubActionsJobLogTail(auth.session.accessToken, owner, repo, jobId, GITHUB_ACTIONS_LOG_READ_BYTES);
            const log = tailCiLog(download.text, { droppedBefore: download.truncated });
            res.json({ jobId, text: log.text, lineCount: log.lineCount, truncated: log.truncated } satisfies QaapGithubJobLogResponse);
        } catch (err) {
            this.respondGithubActionsError(err, auth, res, nls.localize('qaap/githubActions/logFailed', 'The job log could not be read.'));
        }
    }

    /**
     * Re-runs only the failed jobs of one workflow run, as the signed-in user. Like merging, it is limited to the
     * user's own projects: a re-run is a write to a repository the user works in.
     */
    protected async handleRerunGithubActionsFailedJobs(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: nls.localize('qaap/githubActions/notSignedIn', 'Not signed in') });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: nls.localize('qaap/githubActions/signInRequired', 'GitHub sign-in required') });
            return;
        }
        const body = (req.body ?? {}) as Partial<QaapGithubRerunFailedJobsRequest>;
        const owner = this.cleanGithubPathSegment(typeof body.owner === 'string' ? body.owner : undefined);
        const repo = this.cleanGithubPathSegment(typeof body.repo === 'string' ? body.repo : undefined);
        const runId = typeof body.runId === 'number' ? body.runId : Number(body.runId);
        if (!owner || !repo || !Number.isSafeInteger(runId) || runId <= 0) {
            res.status(400).json({ error: nls.localize('qaap/githubActions/invalidRun', 'Invalid workflow run') });
            return;
        }
        try {
            const repository = await this.resolveMergeTargetRepository(auth.session.accessToken, auth.userLogin, owner, repo);
            if (!repository) {
                this.auth.logSecurityEvent('ownership_denied', {
                    action: 'rerun_failed_jobs',
                    userLogin: auth.session.user.login,
                    owner,
                    repo,
                });
                res.status(403).json({ error: nls.localize('qaap/githubActions/notYourProject', 'This workflow run does not belong to one of your QAAP projects') });
                return;
            }
            await rerunGithubWorkflowRunFailedJobs(auth.session.accessToken, owner, repo, runId);
            res.json({ ok: true });
        } catch (err) {
            this.respondGithubActionsError(err, auth, res, nls.localize('qaap/githubActions/rerunFailed', 'The failed jobs could not be re-run.'));
        }
    }

    /**
     * Maps a GitHub failure of an Actions call to a status: a rejected token answers 401 (sign in again), a rate
     * limit 429, a missing resource 404, an expired log 410, a refusal 403 (GitHub's reason), a run that cannot be
     * re-run 409, anything else 502. The token is never in the answer.
     */
    protected respondGithubActionsError(err: unknown, auth: QaapGithubAuthContext, res: Response, fallback: string): void {
        if (this.respondGithubTokenRejected(err, auth, res)) {
            return;
        }
        if ((err as { rateLimited?: boolean }).rateLimited === true) {
            res.status(429).json({ error: nls.localize('qaap/githubActions/rateLimited', 'GitHub rate limit reached. Try again in a minute.') });
            return;
        }
        const status = (err as { status?: number }).status;
        if (status === 404) {
            res.status(404).json({ error: nls.localize('qaap/githubActions/notFound', 'GitHub has no such job or run, or it is not visible to you.') });
            return;
        }
        if (status === 410) {
            res.status(410).json({ error: nls.localize('qaap/githubActions/logExpired', 'GitHub no longer keeps this log.') });
            return;
        }
        if (status === 403) {
            res.status(403).json({ error: err instanceof Error ? err.message : fallback });
            return;
        }
        if (status === 409 || status === 422) {
            res.status(409).json({ error: err instanceof Error ? err.message : fallback });
            return;
        }
        res.status(502).json({ error: err instanceof Error ? err.message : fallback });
    }

    /**
     * Searches GitHub issues across the user's Work Hub repositories (or involvement when none are scoped).
     * Query params: `state=open|closed|all`, `involvement=all|assigned|created|mentioned`,
     * `sort=updated|newest|oldest|comments`, `q=<text>`, `label=<name>`, `repos=owner/name,...`, `page=1`.
     */
    protected async handleSearchGithubIssues(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in', signedIn: false, issues: [], page: 1, hasMore: false, totalCount: 0 });
            return;
        }
        if (auth.kind === 'skip') {
            res.json({ issues: [], page: 1, hasMore: false, totalCount: 0, signedIn: true });
            return;
        }
        const softAuth = this.isSoftAuthQuery(req);
        const stored = auth.session;
        const rawPage = Number.parseInt(typeof req.query.page === 'string' ? req.query.page : '1', 10);
        const page = Number.isInteger(rawPage) && rawPage > 0 ? Math.min(34, rawPage) : 1;
        const perPage = 30;
        const state = parseGithubIssueStateFilter(req.query.state);
        const involvement = parseGithubIssueInvolvementFilter(req.query.involvement);
        const sort = parseGithubIssueSort(req.query.sort);
        const { sort: apiSort, order: apiOrder } = githubIssueSortParams(sort);
        const repositories = this.parseGithubReposQuery(req.query.repos).map(repo => repo.fullName);
        const queries = buildGithubIssueSearchQueries({
            login: stored.user.login,
            state,
            involvement,
            repositories,
            search: typeof req.query.q === 'string' ? req.query.q : undefined,
            label: typeof req.query.label === 'string' ? req.query.label : undefined,
        });
        if (queries.length === 0) {
            res.json({ issues: [], page, hasMore: false, totalCount: 0, signedIn: true });
            return;
        }
        try {
            const lists: Array<Awaited<ReturnType<typeof searchGithubIssues>>['issues']> = [];
            let totalCount = 0;
            let hasMore = false;
            let incompleteResults = false;
            let rateLimited = false;
            // Sequential on purpose: GitHub's secondary rate limits punish concurrent search bursts.
            for (const query of queries) {
                try {
                    const result = await searchGithubIssues(stored.accessToken, {
                        query,
                        sort: apiSort,
                        order: apiOrder,
                        page,
                        perPage,
                    });
                    lists.push(result.issues);
                    totalCount += result.totalCount;
                    if (page * perPage < result.totalCount) {
                        hasMore = true;
                    }
                    if (result.incompleteResults) {
                        incompleteResults = true;
                    }
                } catch (err) {
                    if ((err as { status?: number }).status === 401 || lists.length === 0) {
                        throw err;
                    }
                    rateLimited = rateLimited || (err as { rateLimited?: boolean }).rateLimited === true;
                    incompleteResults = true;
                    if (rateLimited) {
                        break;
                    }
                }
            }
            res.json({
                issues: mergeGithubIssueSummaries(lists, sort),
                page,
                hasMore,
                totalCount,
                incompleteResults,
                rateLimited: rateLimited || undefined,
                signedIn: true,
            });
        } catch (err) {
            const status = (err as { status?: number }).status;
            const rateLimited = (err as { rateLimited?: boolean }).rateLimited === true;
            if (status === 401) {
                const code = this.reportDesktopCredentialRejected(auth) ? 'github_sign_in_required' : 'session_expired';
                res.status(softAuth ? 200 : 401).json({
                    error: 'GitHub session expired',
                    code,
                    signedIn: false,
                    issues: [],
                    page: 1,
                    hasMore: false,
                    totalCount: 0,
                });
                return;
            }
            if (rateLimited) {
                res.status(429).json({
                    error: 'GitHub search rate limit reached. Try again in a minute.',
                    signedIn: true,
                    rateLimited: true,
                    issues: [],
                    page,
                    hasMore: false,
                    totalCount: 0,
                });
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to load issues';
            res.status(502).json({ error: message, signedIn: true, issues: [], page, hasMore: false, totalCount: 0 });
        }
    }

    /** Full detail and comments for one GitHub issue. */
    protected async handleGithubIssueDetail(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in', comments: [] });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required', comments: [] });
            return;
        }
        const segment = (value: unknown): string | undefined => {
            try {
                return this.cleanGithubPathSegment(typeof value === 'string' ? value : undefined);
            } catch {
                return undefined;
            }
        };
        const owner = segment(req.query.owner);
        const repo = segment(req.query.repo);
        const number = Number(req.query.number);
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) {
            res.status(400).json({ error: 'Invalid issue', comments: [] });
            return;
        }
        try {
            const detail = await fetchGithubIssueDetail(auth.session.accessToken, owner, repo, number);
            res.json(detail);
        } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 401) {
                this.reportDesktopCredentialRejected(auth);
                res.status(401).json({ error: 'GitHub session expired', signedIn: false, comments: [] });
                return;
            }
            res.status(status === 404 ? 404 : 502).json({
                error: err instanceof Error ? err.message : 'Failed to load issue',
                comments: [],
            });
        }
    }

    /** The detail of the pull request whose head is `branch` (404 when the branch has none). */
    protected async handleGithubPullRequestByBranch(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const segment = (value: unknown): string | undefined => {
            try {
                return this.cleanGithubPathSegment(typeof value === 'string' ? value : undefined);
            } catch {
                return undefined;
            }
        };
        const owner = segment(req.query.owner);
        const repo = segment(req.query.repo);
        const branch = typeof req.query.branch === 'string' ? req.query.branch : '';
        if (!owner || !repo || !GITHUB_BRANCH_NAME_PATTERN.test(branch)) {
            res.status(400).json({ error: 'Invalid branch' });
            return;
        }
        try {
            const number = await fetchGithubPullRequestNumberForBranch(auth.session.accessToken, owner, repo, branch);
            if (number === undefined) {
                res.status(404).json({ error: 'No pull request for this branch' });
                return;
            }
            const pullRequest = await fetchGithubPullRequestDetail(auth.session.accessToken, owner, repo, number);
            res.json({ pullRequest });
        } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 401) {
                this.reportDesktopCredentialRejected(auth);
                res.status(401).json({ error: 'GitHub session expired', signedIn: false });
                return;
            }
            res.status(status === 404 ? 404 : 502).json({ error: err instanceof Error ? err.message : 'Failed to load pull request' });
        }
    }

    /**
     * `?owner=&repo=`: the repository's most recently updated pull requests, any state, as `#number title` references
     * (the composer's `#` menu). GitHub answers only what the session's token can see.
     */
    protected async handleGithubRepositoryPullRequests(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ signedIn: false, pullRequests: [] });
            return;
        }
        if (auth.kind === 'skip') {
            res.json({ signedIn: false, pullRequests: [] });
            return;
        }
        const segment = (value: unknown): string | undefined => {
            try {
                return this.cleanGithubPathSegment(typeof value === 'string' ? value : undefined);
            } catch {
                return undefined;
            }
        };
        const owner = segment(req.query.owner);
        const repo = segment(req.query.repo);
        if (!owner || !repo) {
            res.status(400).json({ error: 'Invalid repository' });
            return;
        }
        try {
            const pullRequests = await fetchGithubRepositoryPullRequestRefs(auth.session.accessToken, owner, repo);
            res.setHeader('cache-control', 'no-store');
            res.json({ signedIn: true, pullRequests });
        } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 401) {
                this.reportDesktopCredentialRejected(auth);
                res.status(401).json({ signedIn: false, pullRequests: [] });
                return;
            }
            res.status(status === 404 ? 404 : 502).json({ error: err instanceof Error ? err.message : 'Failed to load pull requests' });
        }
    }

    /** `repos=owner/name,owner2/name2` — Work Hub inbox scans multiple GitHub repositories. */
    protected parseGithubReposQuery(raw: unknown): QaapGithubRepositorySummary[] {
        if (typeof raw !== 'string' || !raw.trim()) {
            return [];
        }
        const now = new Date().toISOString();
        const repositories: QaapGithubRepositorySummary[] = [];
        for (const entry of raw.split(',')) {
            const trimmed = entry.trim();
            if (!trimmed) {
                continue;
            }
            const slash = trimmed.indexOf('/');
            if (slash <= 0 || slash >= trimmed.length - 1) {
                continue;
            }
            const owner = trimmed.slice(0, slash);
            const name = trimmed.slice(slash + 1);
            const fullName = `${owner}/${name}`;
            repositories.push({
                id: 0,
                fullName,
                owner,
                name,
                cloneUrl: `https://github.com/${fullName}.git`,
                htmlUrl: `https://github.com/${fullName}`,
                defaultBranch: 'main',
                private: false,
                updatedAt: now,
            });
        }
        return repositories;
    }

    protected async handleMergeGithubPullRequest(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const stored = auth.session;
        const body = (req.body ?? {}) as Partial<QaapGithubMergePullRequestRequest>;
        const owner = this.cleanGithubPathSegment(body.owner);
        const repo = this.cleanGithubPathSegment(body.repo);
        const number = typeof body.number === 'number' ? body.number : Number(body.number);
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) {
            res.status(400).json({ error: 'Invalid pull request' });
            return;
        }
        try {
            const repository = await this.resolveMergeTargetRepository(stored.accessToken, auth.userLogin, owner, repo);
            if (!repository) {
                this.auth.logSecurityEvent('ownership_denied', {
                    action: 'merge_pull_request',
                    userLogin: stored.user.login,
                    owner,
                    repo,
                });
                res.status(403).json({ error: 'Pull request does not belong to one of your QAAP projects' });
                return;
            }
            const result = await mergeGithubPullRequest(stored.accessToken, { owner, repo, number });
            // The merged PR must not keep showing as open in the cached all-PRs listing.
            this.pullRequestSearch.invalidateUser(stored.user.login);
            res.json(result);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to merge pull request';
            res.status(502).json({ error: message });
        }
    }

    /**
     * Publishes a comment, a review or a new description, as the signed-in user. Unlike merging, it is not limited to the
     * user's projects: the pull requests they were asked to review are usually in someone else's. GitHub decides who may.
     */
    protected async handleWriteGithubPullRequest(req: Request, res: Response): Promise<void> {
        const auth = await this.authenticateGithub(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const request = this.parsePullRequestWrite(req.body);
        if (typeof request === 'string') {
            res.status(400).json({ error: request });
            return;
        }
        const { owner, repo, number, body } = request;
        const token = auth.session.accessToken;
        try {
            if (request.action === 'comment') {
                await createGithubIssueComment(token, owner, repo, number, body);
            } else if (request.action === 'review') {
                await createGithubPullRequestReview(token, { owner, repo, number, verdict: request.verdict, body });
            } else {
                const normalize = (text: string): string => text.replace(/\r\n/g, '\n').trim();
                const current = await fetchGithubPullRequestRecord(token, owner, repo, number);
                if (normalize(current.body) !== normalize(request.previousBody)) {
                    res.status(409).json({ error: 'The description changed on GitHub', code: 'description_changed' });
                    return;
                }
                await updateGithubPullRequest(token, { owner, repo, number, body });
            }
            this.pullRequestSearch.invalidateUser(auth.session.user.login);
            res.json({ published: true });
        } catch (err) {
            const status = (err as { status?: number }).status;
            if (status === 401) {
                this.reportDesktopCredentialRejected(auth);
                res.status(401).json({ error: 'GitHub session expired', signedIn: false });
                return;
            }
            const refused = status === 403 || status === 404 || status === 422;
            res.status(refused ? status : 502).json({ error: err instanceof Error ? err.message : 'GitHub did not accept it' });
        }
    }

    /** The checked request, or the reason it is refused. */
    protected parsePullRequestWrite(input: unknown): QaapGithubPullRequestWriteRequest | string {
        const raw = (input ?? {}) as { [key: string]: unknown };
        let owner: string | undefined;
        let repo: string | undefined;
        try {
            owner = this.cleanGithubPathSegment(typeof raw.owner === 'string' ? raw.owner : undefined);
            repo = this.cleanGithubPathSegment(typeof raw.repo === 'string' ? raw.repo : undefined);
        } catch {
            return 'Invalid pull request';
        }
        const number = Number(raw.number);
        if (!owner || !repo || !Number.isInteger(number) || number <= 0) {
            return 'Invalid pull request';
        }
        const body = typeof raw.body === 'string' ? raw.body.trim() : '';
        if (body.length > QAAP_GITHUB_BODY_MAX_LENGTH) {
            return 'The text is longer than GitHub allows';
        }
        const target = { owner, repo, number, body };
        if (raw.action === 'description' && typeof raw.previousBody === 'string') {
            return { ...target, action: 'description', previousBody: raw.previousBody };
        }
        if (raw.action === 'review' && (raw.verdict === 'approve' || raw.verdict === 'comment' || raw.verdict === 'request_changes')) {
            return body || raw.verdict === 'approve' ? { ...target, action: 'review', verdict: raw.verdict } : 'Write something first';
        }
        if (raw.action === 'comment') {
            return body ? { ...target, action: 'comment' } : 'Write something first';
        }
        return 'Invalid request';
    }

    protected async handleOpenGithubRepository(req: Request, res: Response): Promise<void> {
        // Registered first so a client that leaves during the GitHub lookup cancels git before it starts.
        const signal = this.abortOnResponseClose(res);
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            if (isQaapDesktopRuntime()) {
                // Desktop without a Qaap GitHub session: the project is the user's own checkout on their
                // own machine, so it opens like a folder; a clone uses the user's local git credentials.
                await this.openDesktopRepositoryWithLocalGit(req, res, auth.userLogin, signal);
                return;
            }
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const stored = auth.session;
        const owner = this.cleanGithubPathSegment(req.params.owner as string);
        const repoName = this.cleanGithubPathSegment(req.params.repo as string);
        if (!owner || !repoName) {
            res.status(400).json({ error: 'Invalid repository path' });
            return;
        }
        // Opening clones a missing repository. Hub state can still point at a project the user just
        // removed, so only an explicit import may clone it again; anything else would resurrect it.
        const explicit = (req.body as { explicit?: unknown } | undefined)?.explicit === true;
        if (!explicit && this.projectSessions.isRepositoryRemoved(auth.userLogin, `github:${owner}/${repoName}`)) {
            res.status(410).json({ error: 'This project was removed. Import the repository again to restore it.', code: 'repository_removed' });
            return;
        }
        try {
            const repository = await this.resolveAccessibleRepository(stored.accessToken, owner, repoName);
            if (!repository) {
                this.auth.logSecurityEvent('ownership_denied', {
                    action: 'open_repository',
                    userLogin: stored.user.login,
                    owner,
                    repo: repoName,
                });
                res.status(403).json({ error: 'Forbidden' });
                return;
            }
            const workspacePath = await this.ensureRepositoryWorkspace(repository, stored.accessToken, auth.userLogin, signal);
            this.rememberGithubCloneSession(auth.userLogin, repository);
            res.json({
                repository,
                workspaceUri: FileUri.create(workspacePath).toString(),
            });
        } catch (err) {
            if (this.respondBillingQuotaError(err, res)) {
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to prepare repository workspace';
            res.status(502).json({ error: message });
        }
    }

    /**
     * Desktop-only open of `owner/repo` when there is no Qaap GitHub session (the skip-auth guard).
     * An existing checkout at the caller's canonical path opens without any network call. A missing one
     * is cloned with the backend's own git, which runs as the desktop user and so reaches their git
     * credential helpers (`gh auth setup-git`, the keychain) exactly like git in a terminal; Qaap itself
     * never sees a token here. Web/VPS never reach this (doc/qaap-github-token-boundary.md).
     */
    protected async openDesktopRepositoryWithLocalGit(req: Request, res: Response, userLogin: string, signal: AbortSignal): Promise<void> {
        const owner = this.cleanGithubPathSegment(req.params.owner as string);
        const repoName = this.cleanGithubPathSegment(req.params.repo as string);
        if (!owner || !repoName) {
            res.status(400).json({ error: 'Invalid repository path' });
            return;
        }
        const explicit = (req.body as { explicit?: unknown } | undefined)?.explicit === true;
        if (!explicit && this.projectSessions.isRepositoryRemoved(userLogin, `github:${owner}/${repoName}`)) {
            res.status(410).json({ error: 'This project was removed. Import the repository again to restore it.', code: 'repository_removed' });
            return;
        }
        const target = resolveRepositoryWorkspacePath(this.reposRoot, userLogin, owner, repoName);
        if (!isPathUnderUserWorkspace(target, this.reposRoot, userLogin)) {
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        try {
            let repository: QaapGithubRepositorySummary;
            let workspacePath: string;
            if (await this.isGitRepository(target)) {
                repository = this.localCheckoutRepositorySummary(owner, repoName, await this.localCheckoutBranch(target));
                workspacePath = target;
            } else {
                // Public metadata when GitHub answers anonymously; a private repository still clones
                // through the user's own credential helper.
                repository = await this.fetchRepositoryForClone(undefined, owner, repoName)
                    .catch(() => this.localCheckoutRepositorySummary(owner, repoName, undefined));
                workspacePath = await this.ensureRepositoryWorkspace(repository, undefined, userLogin, signal);
            }
            this.rememberGithubCloneSession(userLogin, repository);
            res.json({ repository, workspaceUri: FileUri.create(workspacePath).toString() });
        } catch (err) {
            if (this.respondBillingQuotaError(err, res)) {
                return;
            }
            const detail = err instanceof Error ? err.message : String(err);
            res.status(502).json({
                error: `${detail}. Qaap uses your local git credentials for this clone; run \`gh auth login\` (or sign in with GitHub in Qaap) and try again.`,
            });
        }
    }

    /** The checked-out branch of a local checkout, when it is on one. */
    protected async localCheckoutBranch(target: string): Promise<string | undefined> {
        const branch = await this.runGitOutput(['-C', target, 'symbolic-ref', '--quiet', '--short', 'HEAD'], target).catch(() => '');
        return branch.trim() || undefined;
    }

    /** Summary of `owner/name` built without GitHub: what the hub needs to show and re-open the project. */
    protected localCheckoutRepositorySummary(owner: string, name: string, branch: string | undefined): QaapGithubRepositorySummary {
        return {
            id: 0,
            fullName: `${owner}/${name}`,
            owner,
            name,
            cloneUrl: `https://github.com/${owner}/${name}.git`,
            htmlUrl: `https://github.com/${owner}/${name}`,
            defaultBranch: branch ?? 'main',
            // Unknown without GitHub; private is the conservative answer.
            private: true,
            updatedAt: new Date().toISOString(),
        };
    }

    /**
     * Clone `owner/repo` again into the caller's canonical path when the project is still in their list but
     * its clone is gone from disk (deleted, or data restored without clones), so an agent task can start.
     * Same path as opening the project: the caller's own token, the repository looked up among those they
     * can reach, {@link ensureRepositoryWorkspace}. A project the user removed stays removed. Throws an
     * error whose message is a readable reason.
     */
    async restoreMissingRepositoryClone(
        auth: Extract<QaapGithubAuthContext, { kind: 'authenticated' }>,
        owner: string,
        repo: string,
    ): Promise<string> {
        if (this.projectSessions.isRepositoryRemoved(auth.userLogin, `github:${owner}/${repo}`)) {
            throw new Error('This project was removed. Import the repository again to restore it.');
        }
        let repository: QaapGithubRepositorySummary | undefined;
        let workspacePath: string;
        try {
            repository = await this.resolveAccessibleRepository(auth.session.accessToken, owner, repo);
            if (!repository) {
                this.auth.logSecurityEvent('ownership_denied', { action: 'clone_repository', userLogin: auth.userLogin, owner, repo });
                throw new Error('The repository no longer exists on GitHub, or you do not have access to it.');
            }
            workspacePath = await this.ensureRepositoryWorkspace(repository, auth.session.accessToken, auth.userLogin);
        } catch (err) {
            if (err instanceof QaapPlanRepoLimitError || err instanceof QaapPlanStorageLimitError) {
                throw err;
            }
            throw new Error(describeRepositoryImportFailure(err instanceof Error ? err.message : String(err)));
        }
        this.rememberGithubCloneSession(auth.userLogin, repository);
        return workspacePath;
    }

    /**
     * Remove the card of the caller's task worktree `{worktreesRoot}/{login}/{slug}` from the hub for good:
     * it has no clone of its own to delete, and a removal only the browser remembered came back on reload
     * (production, Oct 2026). Recorded as `worktree:{login}/{slug}`, like {@link qaapProjectRemovalIdentity}
     * resolves every key of the card. The worktree and its source clone stay on disk.
     */
    protected handleRemoveWorktreeProject(req: Request, res: Response): void {
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const login = this.auth.resolveUserLogin(auth);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const slug = this.cleanGithubPathSegment(req.params.slug as string);
        if (!slug) {
            res.status(400).json({ error: 'Invalid worktree' });
            return;
        }
        const identity = `worktree:${safeUserIdSegment(login) || '__anonymous__'}/${slug}`.toLowerCase();
        this.projectSessions.deleteForUser(login, identity);
        this.projectSessions.markRepositoryRemoved(login, identity);
        res.json({ removed: true, slug });
    }

    /**
     * Remove the authenticated user's on-disk clone of `owner/repo` from this VPS.
     * Does not delete the GitHub remote. Cross-tenant isolation is path-based: the
     * target is always `{reposRoot}/users/{callerLogin}/{owner}/{repo}`.
     */
    protected async handleDeleteGithubRepository(req: Request, res: Response): Promise<void> {
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const login = this.auth.resolveUserLogin(auth);
        if (!login) {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const owner = this.cleanGithubPathSegment(req.params.owner as string);
        const repoName = this.cleanGithubPathSegment(req.params.repo as string);
        if (!owner || !repoName) {
            res.status(400).json({ error: 'Invalid repository path' });
            return;
        }
        const target = resolveRepositoryWorkspacePath(this.reposRoot, login, owner, repoName);
        if (!isPathUnderUserWorkspace(target, this.reposRoot, login)) {
            this.auth.logSecurityEvent('ownership_denied', {
                action: 'delete_repository',
                userLogin: login,
                owner,
                repo: repoName,
            });
            res.status(403).json({ error: 'Forbidden' });
            return;
        }
        // Record the removal before touching the disk: the hub deletes the project's task transcripts in
        // parallel, and those write checkpoint refs into the clone's .git while it is being deleted. If the
        // directory delete loses that race the project must still stay removed (no card on reload).
        this.projectSessions.deleteForUser(login, `github:${owner}/${repoName}`);
        this.projectSessions.markRepositoryRemoved(login, `github:${owner}/${repoName}`);
        githubRepositoryListCache.clear();
        this.releasePreviewsForWorkspace(login, target);
        // Path-keyed state (task conversations, terminals, recent workspaces, worktrees) lists the project again.
        await this.forgetRemovedRepository(login, owner, repoName).catch(err =>
            console.warn('[qaap-oauth] Failed to forget removed repository state:', `${owner}/${repoName}`, err instanceof Error ? err.message : String(err)));
        const removed = await this.removeRepositoryWorkspace(target);
        if (!removed) {
            this.scheduleRepositoryWorkspaceCleanup(target);
        }
        res.json({ deleted: true, owner, repo: repoName, cleanupPending: !removed });
    }

    /**
     * Frees the clone's path. What this uid cannot delete, notably the git objects and checkpoint refs
     * the agent uid writes into `.git` (also while the delete runs), goes to the trash and is purged in
     * the background. Resolves false when the directory is still there afterwards.
     */
    protected async removeRepositoryWorkspace(target: string): Promise<boolean> {
        if (!await this.pathExists(target)) {
            return true;
        }
        try {
            await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch (err) {
            console.warn('[qaap-oauth] Failed to remove repository workspace, moving it to the trash:', target, err instanceof Error ? err.message : String(err));
        }
        if (await this.pathExists(target) && await this.moveRepositoryWorkspaceToTrash(target)) {
            this.purgeRepositoryTrash(path.dirname(target)).catch(() => undefined);
        }
        return !await this.pathExists(target);
    }

    /** Hidden sibling name prefix of a clone moved to the trash. */
    protected repositoryTrashPrefix(target: string): string {
        return `.qaap-trash-${path.basename(target)}-`;
    }

    /**
     * Renames `target` to a hidden sibling, which needs write access to the owner directory only, not
     * to the agent-owned files inside. It stays in the same directory on purpose: moving a directory
     * to another parent also needs write access to the directory itself (its `..` entry). Dot-prefixed
     * names are skipped by repo listings and are invalid repo names.
     */
    protected async moveRepositoryWorkspaceToTrash(target: string): Promise<boolean> {
        const trashed = path.join(path.dirname(target), `${this.repositoryTrashPrefix(target)}${Date.now()}-${randomBytes(4).toString('hex')}`);
        try {
            await fs.rename(target, trashed);
            return true;
        } catch (err) {
            console.warn('[qaap-oauth] Failed to move repository workspace to the trash:', target, err instanceof Error ? err.message : String(err));
            return false;
        }
    }

    /**
     * Deletes the trashed clones in an owner directory. What this uid cannot delete is deleted by the
     * agent identity that wrote it (the tenant worker / dropped uid), with no more rights than the agent has.
     */
    protected async purgeRepositoryTrash(ownerDirectory: string): Promise<void> {
        let entries: string[];
        try {
            // Never follow an owner directory an agent replaced with a symlink out of its workspace.
            if (!(await fs.lstat(ownerDirectory)).isDirectory()) {
                return;
            }
            entries = await fs.readdir(ownerDirectory);
        } catch {
            return;
        }
        for (const entry of entries.filter(name => name.startsWith('.qaap-trash-'))) {
            const trashed = path.join(ownerDirectory, entry);
            await fs.rm(trashed, { recursive: true, force: true }).catch(() => undefined);
            if (!await this.pathExists(trashed)) {
                continue;
            }
            try {
                await this.removeAsRepositoryAgent(ownerDirectory, entry);
            } catch (err) {
                console.warn('[qaap-oauth] Failed to purge trashed repository workspace:', trashed, err instanceof Error ? err.message : String(err));
            }
        }
    }

    /** `rm -rf` of `entry` (relative, so it means the same inside the tenant worker) as the tenant. */
    protected async removeAsRepositoryAgent(ownerDirectory: string, entry: string, timeoutMs = 5 * 60_000): Promise<void> {
        if (!this.tenantProcess) {
            throw new Error('the tenant worker is not bound');
        }
        const env: NodeJS.ProcessEnv = {};
        for (const key of ['PATH', 'DOCKER_HOST', 'LANG', 'LC_ALL']) {
            const value = process.env[key];
            if (value) {
                env[key] = value;
            }
        }
        const child = await this.tenantProcess.spawnArgvPreparedAsync('rm', ['-rf', '--', `./${entry}`], {
            cwd: ownerDirectory,
            env: this.tenantProcess.resolveProcessEnv(ownerDirectory, env),
            stdio: ['ignore', 'ignore', 'pipe'],
            detached: true,
        });
        await new Promise<void>((resolve, reject) => {
            let stderr = '';
            const timer = setTimeout(() => child.kill(), timeoutMs);
            child.stderr?.on('data', (chunk: Buffer) => {
                stderr = (stderr + chunk.toString()).slice(-2000);
            });
            child.once('error', err => {
                clearTimeout(timer);
                reject(err);
            });
            child.once('close', code => {
                clearTimeout(timer);
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(stderr.trim() || `rm exited with ${code}`));
                }
            });
        });
    }

    protected scheduleRepositoryWorkspaceCleanup(target: string, delaysMs: readonly number[] = [5_000, 30_000, 120_000]): void {
        const [delay, ...rest] = delaysMs;
        if (delay === undefined) {
            console.error('[qaap-oauth] Giving up removing repository workspace:', target);
            return;
        }
        const timer = setTimeout(async () => {
            if (!await this.removeRepositoryWorkspace(target)) {
                this.scheduleRepositoryWorkspaceCleanup(target, rest);
            }
        }, delay);
        timer.unref?.();
    }

    protected releasePreviewsForWorkspace(login: string, workspacePath: string): void {
        const records = this.portRegistry?.listForOwnerUnderRoot(login, workspacePath) ?? [];
        for (const record of records) {
            const pid = record.osProcessId;
            if (typeof pid === 'number' && !isSelfOrUnsafeSignalTarget(pid)) {
                try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
                if (canSignalProcessGroup(pid)) {
                    try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone */ }
                }
            }
            this.portRegistry.releasePreview(record.previewId, login);
        }
    }

    /**
     * "New local project": a fresh folder under the caller's repos root, `git init`ed with an empty
     * first commit so diffs, review and task worktrees have a HEAD. Never clones or touches GitHub.
     */
    protected async handleCreateLocalProject(req: Request, res: Response): Promise<void> {
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        // Skip-auth is honoured only on the desktop runtime (see localProjectOwnerLogin); elsewhere it stays a 503.
        const login = localProjectOwnerLogin(auth, isQaapDesktopRuntime());
        if (!login) {
            res.status(503).json({ error: 'Sign-in required' });
            return;
        }
        const body = (req.body ?? {}) as { name?: unknown };
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const target = resolveLocalProjectWorkspacePath(this.reposRoot, login, name);
        if (!target) {
            res.status(400).json({ error: 'Use letters, numbers, dashes, underscores, or dots for the project name.' });
            return;
        }
        if (existsSync(target)) {
            res.status(409).json({ error: `A local project named ${name} already exists.` });
            return;
        }
        try {
            await fs.mkdir(target, { recursive: true, mode: 0o700 });
            await runLocalProjectGit(target, ['init', '-q']);
            await runLocalProjectGit(target, [
                '-c', 'user.name=Qaap', '-c', 'user.email=qaap@localhost',
                'commit', '--allow-empty', '-q', '-m', 'Initial commit',
            ]);
        } catch (err) {
            // The folder did not exist before this request, so removing it cannot touch user data.
            await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
            const detail = err instanceof Error ? err.message : String(err);
            res.status(500).json({ error: `Could not create the local project: ${detail}` });
            return;
        }
        // The tenant agent sweep ran before this folder existed: grant the agent its parent and the project itself.
        // Without the grant the agent cannot open the project (EACCES), so fail the request instead of leaving it behind.
        try {
            await this.workspaceDirectoryAccess?.grantAgentAccess(login, [path.dirname(target), target]);
        } catch (err) {
            await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
            const detail = err instanceof Error ? err.message : String(err);
            console.warn(`[qaap-oauth] could not grant the agent access to local project ${target}: ${detail}`);
            res.status(500).json({ error: `Could not give the agent access to the local project: ${detail}` });
            return;
        }
        res.json({ name, workspaceUri: FileUri.create(target).toString() });
    }

    protected async handleCreateGithubRepository(req: Request, res: Response): Promise<void> {
        // Registered first so a client that leaves during the GitHub lookup cancels git before it starts.
        const signal = this.abortOnResponseClose(res);
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        if (auth.kind === 'skip') {
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const stored = auth.session;
        const body = (req.body ?? {}) as Partial<QaapGithubCreateRepositoryRequest>;
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!this.isValidRepositoryName(name)) {
            res.status(400).json({ error: 'Invalid repository name' });
            return;
        }
        if (this.refuseReservedWorktreesName(name, res)) {
            return;
        }
        const startedAt = Date.now();
        const outcome = (result: string, detail?: string): void => console.info(
            `[qaap-oauth] create-repo ${result}: ${name} (${Date.now() - startedAt} ms)${detail ? `: ${detail.slice(0, 300)}` : ''}`);
        try {
            await this.assertBillingAllowsNewRepo(auth.userLogin);
            const repository = await createGithubRepository(stored.accessToken, {
                name,
                private: body.private ?? true,
                description: typeof body.description === 'string' ? body.description.trim() : undefined,
            });
            githubRepositoryListCache.clear();
            let workspacePath: string;
            try {
                workspacePath = await this.ensureRepositoryWorkspace(repository, stored.accessToken, auth.userLogin, signal);
            } catch (err) {
                if (this.respondBillingQuotaError(err, res)) {
                    outcome('refused-quota', 'created on GitHub, clone refused by the plan');
                    return;
                }
                // The GitHub repository exists now; only the clone failed or was cancelled.
                const detail = err instanceof Error ? err.message : String(err);
                outcome('clone-failed', redactGitCredentials(detail));
                res.status(502).json({
                    error: `Repository ${repository.fullName} was created on GitHub, but it could not be cloned yet (${detail}). `
                        + 'Open it from your repository list to clone it into your workspace.',
                });
                return;
            }
            this.rememberGithubCloneSession(auth.userLogin, repository);
            outcome('created');
            res.json({
                repository,
                workspaceUri: FileUri.create(workspacePath).toString(),
            });
        } catch (err) {
            if (this.respondBillingQuotaError(err, res)) {
                outcome('refused-quota');
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to create GitHub repository';
            outcome('failed', redactGitCredentials(message));
            res.status(502).json({ error: message });
        }
    }

    protected async handleCloneGithubRepository(req: Request, res: Response): Promise<void> {
        // Registered first so a client that leaves during the GitHub lookup cancels git before it starts.
        const signal = this.abortOnResponseClose(res);
        const auth = this.auth.authenticate(req);
        const body = (req.body ?? {}) as Partial<QaapGithubOpenRepositoryRequest>;
        const parsed = this.parseGithubRepositoryInput(typeof body.repository === 'string' ? body.repository : '');
        if (!parsed) {
            res.status(400).json({ error: 'Enter a GitHub repository as owner/name or URL' });
            return;
        }
        if (this.refuseReservedWorktreesName(parsed.name, res)) {
            return;
        }
        if (auth.kind === 'unauthorized') {
            // Importing clones onto this server's disk: never for a caller without a session (it would be an
            // unauthenticated, unlimited way to spend disk, network and GitHub API quota).
            res.status(401).json({ error: importSignInRequiredMessage(), code: QAAP_IMPORT_SIGN_IN_REQUIRED_CODE });
            return;
        }
        try {
            let repository: QaapGithubRepositorySummary;
            let accessToken: string | undefined;
            let userLogin: string;
            if (auth.kind === 'authenticated') {
                accessToken = auth.session.accessToken;
                userLogin = auth.userLogin;
                // The clone-by-URL endpoint intentionally supports any public GitHub repository,
                // not only repositories returned by /user/repos. GitHub still enforces private-repo
                // access here because the request carries the authenticated user's token.
                repository = await this.fetchRepositoryForClone(accessToken, parsed.owner, parsed.name);
            } else {
                userLogin = auth.userLogin;
                repository = await this.fetchRepositoryForClone(undefined, parsed.owner, parsed.name);
            }
            const workspacePath = await this.ensureRepositoryWorkspace(repository, accessToken, userLogin, signal);
            this.rememberGithubCloneSession(userLogin, repository);
            res.json({
                repository,
                workspaceUri: FileUri.create(workspacePath).toString(),
            });
        } catch (err) {
            if (this.respondBillingQuotaError(err, res)) {
                return;
            }
            if (this.respondGithubTokenRejected(err, auth, res)) {
                return;
            }
            const message = err instanceof Error ? err.message : 'Failed to clone GitHub repository';
            res.status(502).json({ error: message });
        }
    }

    /**
     * Start a background import. Validation and authentication answer synchronously; the GitHub
     * lookup, clone/fetch and registration run in a job the browser polls, so the dialog can show
     * phases + git progress, be closed without killing the clone, and cancel explicitly.
     */
    protected handleStartWorkspaceJob(req: Request, res: Response): void {
        const registry = this.workspaceJobs;
        if (!registry) {
            res.status(404).json({ error: 'Background repository imports are not available' });
            return;
        }
        const auth = this.auth.authenticate(req);
        if (auth.kind === 'skip' && this.desktopCredential?.isEnabled()) {
            // Desktop without a Qaap GitHub session: the user's own credential (gh, GH_TOKEN) lists and opens their repositories.
            this.withDesktopGithubCredential(auth)
                .then(resolved => this.startWorkspaceJob(req, res, registry, resolved))
                .catch(err => {
                    if (!res.headersSent) {
                        res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start the repository import' });
                    }
                });
            return;
        }
        this.startWorkspaceJob(req, res, registry, auth);
    }

    protected startWorkspaceJob(req: Request, res: Response, registry: QaapGithubWorkspaceJobRegistry, auth: QaapGithubAuthContext): void {
        const body = (req.body ?? {}) as Partial<Record<'kind' | 'repository' | 'owner' | 'name', unknown>>;
        const kind = body.kind === 'open' || body.kind === 'clone' ? body.kind : undefined;
        let target: { owner: string; name: string } | undefined;
        if (kind === 'clone') {
            target = this.parseGithubRepositoryInput(typeof body.repository === 'string' ? body.repository : '');
        } else if (kind === 'open') {
            const owner = this.cleanGithubPathSegment(typeof body.owner === 'string' ? body.owner : undefined);
            const name = this.cleanGithubPathSegment(typeof body.name === 'string' ? body.name : undefined);
            target = owner && name ? { owner, name } : undefined;
        }
        if (!kind || !target) {
            res.status(400).json({ error: 'Enter a GitHub repository as owner/name or URL' });
            return;
        }
        if (this.refuseReservedWorktreesName(target.name, res)) {
            return;
        }
        if (auth.kind === 'unauthorized') {
            // Same rule for opening and for cloning by URL: an import needs a session (see handleCloneGithubRepository).
            res.status(401).json({ error: importSignInRequiredMessage(), code: QAAP_IMPORT_SIGN_IN_REQUIRED_CODE });
            return;
        }
        if (kind === 'open' && auth.kind === 'skip') {
            // Desktop: the user's own repositories need a GitHub session; the client offers the sign-in.
            // A public clone by URL stays anonymous there, as the Work Hub says ("Public URLs still work").
            if (isQaapDesktopRuntime()) {
                res.status(401).json({ code: 'github_sign_in_required', error: 'GitHub sign-in required' });
                return;
            }
            res.status(503).json({ error: 'GitHub sign-in required' });
            return;
        }
        const identity = {
            accessToken: auth.kind === 'authenticated' ? auth.session.accessToken : undefined,
            userLogin: auth.userLogin,
        };
        const repositoryRequest: QaapGithubWorkspaceJobRequest = kind === 'open'
            ? { kind, owner: target.owner, name: target.name }
            : { kind, repository: `${target.owner}/${target.name}` };
        try {
            const job = registry.start({
                ownerKey: identity.userLogin,
                kind,
                label: `${target.owner}/${target.name}`,
                dedupeKey: `${target.owner}/${target.name}`,
                describeError: err => this.describeWorkspaceJobError(err),
            }, context => this.runWorkspaceJob(repositoryRequest, target!, identity, context).catch(err => {
                throw this.githubTokenRejectedJobError(err, auth) ?? err;
            }));
            res.status(202).json(job);
        } catch (err) {
            if (err instanceof QaapGithubWorkspaceJobError) {
                res.status(429).json({ error: err.code ?? 'workspace_job_rejected', message: err.message });
                return;
            }
            res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to start the repository import' });
        }
    }

    protected handleGetWorkspaceJob(req: Request, res: Response): void {
        const job = this.workspaceJobs?.get(this.workspaceJobOwnerKey(req), String(req.params.id ?? ''));
        if (!job) {
            res.status(404).json({ error: 'Repository import not found' });
            return;
        }
        res.json(job);
    }

    protected handleListWorkspaceJobs(req: Request, res: Response): void {
        res.json({ jobs: this.workspaceJobs?.list(this.workspaceJobOwnerKey(req)) ?? [] });
    }

    protected async handleCancelWorkspaceJob(req: Request, res: Response): Promise<void> {
        const job = await this.workspaceJobs?.cancel(this.workspaceJobOwnerKey(req), String(req.params.id ?? ''));
        if (!job) {
            res.status(404).json({ error: 'Repository import not found' });
            return;
        }
        res.json(job);
    }

    /** Owner of the caller's jobs; anonymous callers only reach jobs through their random id. */
    protected workspaceJobOwnerKey(req: Request): string | undefined {
        const auth = this.auth.authenticate(req);
        return auth.kind === 'unauthorized' ? undefined : auth.userLogin;
    }

    protected async runWorkspaceJob(
        request: QaapGithubWorkspaceJobRequest,
        target: { owner: string; name: string },
        identity: { accessToken: string | undefined; userLogin: string },
        context: QaapGithubWorkspaceJobContext,
    ): Promise<QaapGithubOpenRepositoryResponse> {
        context.report({ phase: 'resolving', percent: 2 });
        let repository: QaapGithubRepositorySummary | undefined;
        if (request.kind === 'open') {
            repository = await this.resolveAccessibleRepository(identity.accessToken!, target.owner, target.name);
            if (!repository) {
                this.auth.logSecurityEvent('ownership_denied', {
                    action: 'open_repository',
                    userLogin: identity.userLogin,
                    owner: target.owner,
                    repo: target.name,
                });
                throw new QaapGithubWorkspaceJobError('You do not have access to this GitHub repository.', 'forbidden');
            }
        } else {
            // Clone-by-URL accepts any public repository; GitHub enforces private access via the token.
            repository = await this.fetchRepositoryForClone(identity.accessToken, target.owner, target.name);
        }
        context.relabel(repository.fullName);
        if (context.signal.aborted) {
            throw this.gitCancelledError();
        }
        let workspacePath: string;
        try {
            workspacePath = await this.ensureRepositoryWorkspace(repository, identity.accessToken, identity.userLogin, context.signal, {
                report: context.report,
                timeoutMs: this.workspaceJobTimeoutMs,
            });
        } catch (err) {
            if (err instanceof QaapPlanRepoLimitError || err instanceof QaapPlanStorageLimitError) {
                const details = err instanceof QaapPlanRepoLimitError
                    ? { limitReason: 'repo_limit' as const, limit: err.limit, activeRepositories: err.activeRepositories }
                    : { limitReason: err.reason, limit: err.limit };
                throw new QaapGithubWorkspaceJobError(err.message, QAAP_PLAN_LIMIT_CODE, details);
            }
            throw err;
        }
        context.report({ phase: 'registering', percent: 98 });
        this.rememberGithubCloneSession(identity.userLogin, repository);
        return { repository, workspaceUri: FileUri.create(workspacePath).toString() };
    }

    protected describeWorkspaceJobError(err: unknown): string {
        if (err instanceof QaapGithubWorkspaceJobError) {
            return err.message;
        }
        return describeRepositoryImportFailure(err instanceof Error ? err.message : String(err));
    }

    protected cleanGithubPathSegment(value: string | undefined): string | undefined {
        const decoded = typeof value === 'string' ? decodeURIComponent(value).trim() : '';
        // `.`/`..` pass the character class but resolve to the user's repos root (or above):
        // a recursive delete of `x/..` would wipe every clone of the caller.
        if (!/^[A-Za-z0-9_.-]+$/.test(decoded) || /^\.+$/.test(decoded)) {
            return undefined;
        }
        return decoded;
    }

    /**
     * A `{repo}.worktrees` folder is where VS Code's "Git: Create Worktree" puts a clone's linked worktrees, and the
     * project identity treats every such folder as that container, never as a clone. A repository with that name could
     * be cloned but never opened, so it is refused up front with a clear reason (400). True when it answered.
     */
    protected refuseReservedWorktreesName(name: string, res: Response): boolean {
        if (!qaapWorktreesContainerSourceName(name)) {
            return false;
        }
        res.status(400).json({
            error: 'Repository names ending in ".worktrees" are reserved in Qaaq for git worktree folders. Rename the repository to use it here.',
            code: 'reserved_worktrees_name',
        });
        return true;
    }

    protected isValidRepositoryName(value: string): boolean {
        return /^[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith('.') && value.length <= 100;
    }

    protected parseGithubRepositoryInput(value: string): { owner: string; name: string } | undefined {
        return parseQaapGithubRepositoryInput(value);
    }

    protected fetchRepositoryForClone(
        accessToken: string | undefined,
        owner: string,
        name: string,
    ): Promise<QaapGithubRepositorySummary> {
        return fetchGithubRepository(accessToken, owner, name);
    }

    protected readonly reposRoot = resolveQaapReposRoot();

    protected async getCurrentWorkspaceRepository(
        accessToken: string,
        userLogin: string,
    ): Promise<QaapGithubRepositorySummary | undefined> {
        const workspaceUri = await this.workspaceServer.getMostRecentlyUsedWorkspace();
        if (!workspaceUri) {
            return undefined;
        }
        const workspacePath = FileUri.fsPath(workspaceUri);
        if (!isPathUnderUserWorkspace(workspacePath, this.reposRoot, userLogin)) {
            return undefined;
        }
        const parsedFullName = parseGithubFullNameFromWorkspacePath(workspacePath);
        if (parsedFullName) {
            const [owner, name] = parsedFullName.split('/');
            return this.resolveAccessibleRepository(accessToken, owner, name);
        }
        const gitRoot = await this.findGitRoot(workspacePath);
        if (!gitRoot) {
            return undefined;
        }
        const remoteUrl = await this.runGitOutput(['-C', gitRoot, 'remote', 'get-url', 'origin'], gitRoot).catch(() => undefined);
        const parsed = remoteUrl ? this.parseGithubRepositoryInput(remoteUrl) : undefined;
        if (!parsed) {
            return undefined;
        }
        return this.resolveAccessibleRepository(accessToken, parsed.owner, parsed.name);
    }

    /**
     * The repository a merge may target: one the signed-in user has as a QAAP project, never just any repository
     * their GitHub token can write to. That is their own clone under their repos root (a task worktree is created
     * from that clone, so it counts through it) that they have not removed, or else the repository of the open
     * workspace, as before. The Work Hub runs several projects at once, so the most recently used workspace is
     * often another project (or a task worktree outside the repos root): it cannot be the only way in.
     * The token must still reach the repository. Paths come from the server, never from the request.
     */
    protected async resolveMergeTargetRepository(
        accessToken: string,
        userLogin: string,
        owner: string,
        repo: string,
    ): Promise<QaapGithubRepositorySummary | undefined> {
        if (this.isOwnGithubProjectClone(userLogin, owner, repo)) {
            const repository = await this.resolveAccessibleRepository(accessToken, owner, repo);
            if (repository) {
                return repository;
            }
        }
        const workspaceRepository = await this.getCurrentWorkspaceRepository(accessToken, userLogin);
        return workspaceRepository
            && workspaceRepository.owner.toLowerCase() === owner.toLowerCase()
            && workspaceRepository.name.toLowerCase() === repo.toLowerCase()
            ? workspaceRepository
            : undefined;
    }

    /** True when `owner/repo` is cloned under this user's own repos root and was not removed as a project. */
    protected isOwnGithubProjectClone(userLogin: string, owner: string, repo: string): boolean {
        const repoKey = `github:${owner}/${repo}`.toLowerCase();
        const clone = this.listOnDiskGithubCloneSessions(userLogin).find(session => session.repoKey.toLowerCase() === repoKey);
        return !!clone && !this.projectSessions.isRepositoryRemoved(userLogin, clone.repoKey);
    }

    protected resolveAccessibleRepository(
        accessToken: string,
        owner: string,
        name: string,
    ): Promise<QaapGithubRepositorySummary | undefined> {
        return fetchAccessibleGithubRepository(accessToken, owner, name);
    }

    protected async filterAccessibleRepositories(
        accessToken: string,
        candidates: QaapGithubRepositorySummary[],
    ): Promise<QaapGithubRepositorySummary[]> {
        if (candidates.length === 0) {
            return [];
        }
        const accessible = await listGithubRepositories(accessToken);
        const allowed = new Set(accessible.map(repo => repo.fullName.toLowerCase()));
        return candidates.filter(repo => allowed.has(repo.fullName.toLowerCase()));
    }

    protected async findGitRoot(workspacePath: string): Promise<string | undefined> {
        let candidate = workspacePath;
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile()) {
                candidate = path.dirname(candidate);
            }
        } catch {
            return undefined;
        }
        const output = await this.runGitOutput(['-C', candidate, 'rev-parse', '--show-toplevel'], candidate).catch(() => undefined);
        return output?.trim() || undefined;
    }

    protected async ensureRepositoryWorkspace(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name' | 'cloneUrl'>,
        accessToken: string | undefined,
        userLogin: string,
        signal?: AbortSignal,
        prepare: QaapWorkspacePrepareOptions = {},
    ): Promise<string> {
        const report: QaapWorkspaceProgressReporter = prepare.report ?? (() => undefined);
        const timeoutMs = prepare.timeoutMs ?? this.workspacePrepareTimeoutMs;
        const gitOptions: QaapGitRunOptions = {
            deadline: Date.now() + timeoutMs,
            signal,
            // A background job owns its whole budget; the per-call cap only protects request-bound work.
            ...(prepare.timeoutMs !== undefined ? { operationTimeoutMs: timeoutMs } : {}),
        };
        const target = resolveRepositoryWorkspacePath(this.reposRoot, userLogin, repository.owner, repository.name);
        report({ phase: 'preparing', percent: 4 });
        await fs.mkdir(path.dirname(target), { recursive: true });
        await this.removeStaleCloneStaging(target);
        await this.moveUnusableWorkspaceToTrash(target, userLogin, repository);
        this.purgeRepositoryTrash(path.dirname(target)).catch(() => undefined);
        if (await this.isGitRepository(target)) {
            // SEC-1/C-3: the open flow only fetches (refs + objects, NO checkout, so no clean/smudge
            // filter runs); the working tree fast-forwards on the tenant's next git operation under the
            // tenant uid. Hosted: tenant git fetches a tokenless bundle the sealed backend fetch wrote.
            report({ phase: 'fetching', percent: 5 });
            const fetchProgress = new QaapGitProgressParser('fetch', report);
            const fetchOptions: QaapGitRunOptions = { ...gitOptions, onStderr: chunk => fetchProgress.push(chunk) };
            if (isQaapHostedEnvironment()) {
                await this.hostedFetchWorkspace(repository, accessToken, target, fetchOptions);
            } else {
                await this.runGit(['-C', target, 'fetch', '--all', '--prune', '--progress'], accessToken, target, fetchOptions);
            }
            return target;
        }
        const targetExists = await this.pathExists(target);
        if (targetExists && (await fs.readdir(target)).length > 0) {
            throw new Error(`Workspace path already exists and is not a Git repository: ${target}`);
        }
        // Reserved until this clone is on disk (then the listing counts it) or has failed: concurrent imports of the
        // same user can no longer all pass the plan check against the same, not yet grown, repository count.
        const releaseRepositorySlot = await this.reserveNewRepositorySlot(userLogin, target);
        try {
            return await this.cloneNewRepositoryWorkspace(repository, accessToken, target, targetExists, gitOptions, report);
        } finally {
            releaseRepositorySlot();
        }
    }

    /** The clone half of {@link ensureRepositoryWorkspace}, run while the caller holds a repository slot. */
    protected async cloneNewRepositoryWorkspace(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name' | 'cloneUrl'>,
        accessToken: string | undefined,
        target: string,
        targetExists: boolean,
        gitOptions: QaapGitRunOptions,
        report: QaapWorkspaceProgressReporter,
    ): Promise<string> {
        // Clone into a hidden sibling and move it into place only once git succeeded. A cancelled or timed-out
        // git (notably inside a tenant container, where killing the exec client does not stop it) may keep
        // writing after we gave up; it must never leave a half-written `.git` at the path the next open
        // trusts as a repository. Dot-prefixed names are skipped by repo listings and invalid repo names.
        const staging = path.join(path.dirname(target), `${this.cloneStagingPrefix(target)}${randomBytes(4).toString('hex')}`);
        report({ phase: 'cloning', percent: 5 });
        const cloneProgress = new QaapGitProgressParser('clone', report);
        try {
            const cloneOptions: QaapGitRunOptions = { ...gitOptions, onStderr: chunk => cloneProgress.push(chunk) };
            if (isQaapHostedEnvironment()) {
                await this.hostedCloneWorkspace(repository, accessToken, target, staging, cloneOptions);
            } else {
                await this.runGit(['clone', '--progress', repository.cloneUrl, path.basename(staging)], accessToken, path.dirname(target), cloneOptions);
            }
            report({ phase: 'finalizing', percent: 95 });
            if (targetExists) {
                await fs.rmdir(target).catch(() => undefined);
            }
            try {
                await fs.rename(staging, target);
            } catch (renameErr) {
                // A concurrent import of the same repository (another tab, or a job racing a direct
                // open) finished first: its clone is as good as ours, so keep it and drop ours.
                if (await this.isGitRepository(target)) {
                    await this.removeCloneStaging(staging);
                    return target;
                }
                throw renameErr;
            }
        } catch (err) {
            await this.removeCloneStaging(staging);
            throw err;
        }
        githubRepositoryListCache.clear();
        const hosted = isQaapHostedEnvironment();
        try {
            // Seeding is best effort: once the shared deadline is spent it fails fast and only warns.
            await seedEmptyRepository(
                target,
                repository.name,
                args => this.runGit(args, hosted ? undefined : accessToken, target, gitOptions),
                hosted ? () => this.hostedPushSeed(repository, accessToken, target) : undefined,
            );
        } catch (err) {
            console.warn('[qaap-oauth] Failed to seed empty repository; workspace will rely on static detection:', err instanceof Error ? err.message : String(err));
        }
        return target;
    }

    /**
     * Moves aside what a removal left at `target` so the import clones cleanly: a project the user
     * removed (its delete may have failed), or a `.git` git no longer accepts, e.g. the agent-owned
     * objects and checkpoint refs this uid could not delete ("fatal: not a git repository").
     */
    protected async moveUnusableWorkspaceToTrash(
        target: string,
        userLogin: string,
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>,
    ): Promise<void> {
        if (!await this.pathExists(target)) {
            return;
        }
        const removed = this.projectSessions.isRepositoryRemoved(userLogin, `github:${repository.owner}/${repository.name}`);
        const brokenGit = !await this.isGitRepository(target) && await this.pathExists(path.join(target, '.git'));
        if (removed || brokenGit) {
            await this.moveRepositoryWorkspaceToTrash(target);
        }
    }

    /**
     * The GitHub URL of a hosted workspace, built from the owner and name its path was derived from
     * ({@link resolveRepositoryWorkspacePath}); never from the agent-writable `.git/config`.
     */
    protected hostedRepositoryUrl(repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>): string {
        const url = this.hostedFetch.toGithubHttpsUrl(`https://github.com/${repository.owner}/${repository.name}.git`);
        if (!url) {
            throw new Error(`Not a GitHub repository: ${repository.owner}/${repository.name}`);
        }
        return url;
    }

    /**
     * Hosted fetch: the sealed backend-uid git downloads what the project lacks into a bundle next to
     * the workspace, then tenant git fetches that file without any credential.
     */
    protected async hostedFetchWorkspace(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>,
        accessToken: string | undefined,
        target: string,
        options: QaapGitRunOptions,
    ): Promise<void> {
        const objectsDirectory = await this.hostedObjectsDirectory(target);
        // The project's tips as haves, so only missing objects are downloaded. Read by tenant git; the
        // sealed fetch ignores ids that are not commits of the objects directory.
        const project = objectsDirectory ? {
            objectsDirectory,
            haves: (await this.runGitOutput(['-C', target, 'for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes'], target, options)).split('\n'),
        } : {};
        await this.withHostedBundle(repository, accessToken, target, project, options, async (bundle, result) => {
            if (result.refs.length === 0) {
                return;
            }
            // Relative to the workspace, so the path means the same inside the tenant worker. Tags
            // pointing into the fetched history are followed automatically and never pruned.
            await this.runGit(['-C', target, 'fetch', '--prune', '--progress', `../${bundle}`, '+refs/heads/*:refs/remotes/origin/*'], undefined, target, options);
        });
    }

    /** Imports the selected branch or current GitHub default into a task-specific ref without giving tenant git credentials. */
    async fetchHostedTaskBase(
        project: { owner: string; repo: string; objectsDirectory: string },
        userLogin: string,
        accessToken: string | undefined,
        selectedRef: string | undefined,
        destinationRef: string,
    ): Promise<string> {
        const repository = { owner: project.owner, name: project.repo };
        const target = resolveRepositoryWorkspacePath(this.reposRoot, userLogin, project.owner, project.repo);
        const options: QaapGitRunOptions = { deadline: Date.now() + 30_000 };
        const haves = (await this.runGitOutput(['-C', target, 'for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes'],
            target, options)).split('\n');
        return this.withHostedBundle(repository, accessToken, target, { objectsDirectory: project.objectsDirectory, haves },
            options, async (bundle, result) => {
                const ref = selectedRef ?? (result.defaultBranch && `refs/heads/${result.defaultBranch}`);
                if (!ref || !result.refs.includes(ref)) {
                    throw new Error('Task base branch is unavailable on GitHub.');
                }
                await this.runGit(['-C', target, 'fetch', '--no-tags', '--no-write-fetch-head', `../${bundle}`, `+${ref}:${destinationRef}`],
                    undefined, target, options);
                return ref.slice('refs/heads/'.length);
            });
    }

    /**
     * Hosted first clone: the sealed backend-uid git writes the whole repository as a bundle, tenant
     * git clones that file into `staging` and points `origin` at GitHub. An empty GitHub repository
     * becomes an empty local repository with that `origin`.
     */
    protected async hostedCloneWorkspace(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>,
        accessToken: string | undefined,
        target: string,
        staging: string,
        options: QaapGitRunOptions,
    ): Promise<void> {
        const parent = path.dirname(staging);
        const name = path.basename(staging);
        const url = this.hostedRepositoryUrl(repository);
        await this.withHostedBundle(repository, accessToken, target, {}, options, async (bundle, result) => {
            if (result.refs.length === 0) {
                await this.runGit(['init', '--quiet', `--initial-branch=${result.defaultBranch ?? 'main'}`, name], undefined, parent, options);
                await this.runGit(['-C', staging, 'remote', 'add', 'origin', url], undefined, staging, options);
                return;
            }
            const branches = result.refs.filter(ref => ref.startsWith('refs/heads/')).map(ref => ref.slice('refs/heads/'.length));
            const branch = result.defaultBranch && branches.includes(result.defaultBranch) ? result.defaultBranch : branches[0];
            await this.runGit(['clone', '--progress', ...(branch ? ['--branch', branch] : ['--no-checkout']), bundle, name], undefined, parent, options);
            await this.runGit(['-C', staging, 'remote', 'set-url', 'origin', url], undefined, staging, options);
        });
    }

    /**
     * Runs `use` with the basename of a fresh bundle in the workspace's parent directory (readable
     * by the tenant), filled by {@link QaapHostedGitFetch}, and removes the file afterwards. The agent
     * owns the directories below the repositories root, so both the create and the remove walk them
     * from that root without following symlinks (R3-2).
     */
    protected async withHostedBundle<T>(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>,
        accessToken: string | undefined,
        target: string,
        project: { objectsDirectory?: string; haves?: readonly string[] },
        options: QaapGitRunOptions,
        use: (bundle: string, result: QaapHostedGitFetchResult) => Promise<T>,
    ): Promise<T> {
        const parent = path.dirname(target);
        this.assertInsideReposRoot(parent);
        const bundle = `${this.cloneStagingPrefix(target)}${randomBytes(4).toString('hex')}.bundle`;
        const bundleFile = path.join(parent, bundle);
        try {
            const result = await this.hostedFetch.fetchBundle({
                url: this.hostedRepositoryUrl(repository),
                token: accessToken,
                bundleFile,
                bundleRoot: this.reposRoot,
                ...project,
            }, {
                signal: options.signal,
                timeoutMs: Math.max(1, this.resolveGitDeadline(options.deadline, options.operationTimeoutMs) - Date.now()),
                onStderr: options.onStderr,
            });
            return await use(bundle, result);
        } finally {
            await this.hostedFetch.removeBundle(this.reposRoot, bundleFile);
        }
    }

    /**
     * The project's own `objects` directory for the sealed fetch, or `undefined` (full download) when
     * `.git` or `objects` is not a plain directory inside the workspace, e.g. a symlink an agent planted.
     */
    protected async hostedObjectsDirectory(target: string): Promise<string | undefined> {
        const gitDir = path.join(target, '.git');
        const objectsDirectory = path.join(gitDir, 'objects');
        try {
            const [gitStat, objectsStat] = [await fs.lstat(gitDir), await fs.lstat(objectsDirectory)];
            if (!gitStat.isDirectory() || !objectsStat.isDirectory()) {
                return undefined;
            }
            const realTarget = realpathSync.native(target);
            const realObjects = realpathSync.native(objectsDirectory);
            return realObjects === path.join(realTarget, '.git', 'objects') ? realObjects : undefined;
        } catch {
            return undefined;
        }
    }

    /** The backend writes the bundle as its own uid: refuse a parent an agent symlinked out of the repos root. */
    protected assertInsideReposRoot(directory: string): void {
        const root = realpathSync.native(this.reposRoot);
        const real = realpathSync.native(directory);
        if (!real.startsWith(root + path.sep)) {
            throw new Error('The workspace directory is outside the repositories root.');
        }
    }

    /** Hosted seed push: the sealed push sends the seed commit of the current branch to the project's own repository. */
    protected async hostedPushSeed(
        repository: Pick<QaapGithubRepositorySummary, 'owner' | 'name'>,
        accessToken: string | undefined,
        target: string,
    ): Promise<void> {
        const objectsDirectory = await this.hostedObjectsDirectory(target);
        if (!accessToken || !objectsDirectory) {
            throw new Error('Pushing the seed needs a GitHub sign-in and a plain repository.');
        }
        const sha = await this.runGitOutput(['-C', target, 'rev-parse', '--verify', 'HEAD^{commit}'], target);
        const branch = await this.runGitOutput(['-C', target, 'symbolic-ref', '--short', 'HEAD'], target);
        await this.hostedPush.push({ objectsDirectory, url: this.hostedRepositoryUrl(repository), sha, ref: `refs/heads/${branch}`, token: accessToken });
    }

    /** Hidden sibling name prefix used for the staging clone of `target`. */
    protected cloneStagingPrefix(target: string): string {
        return `.qaap-clone-${path.basename(target)}-`;
    }

    protected async removeCloneStaging(staging: string): Promise<void> {
        await fs.rm(staging, { recursive: true, force: true }).catch(cleanupErr => {
            console.warn(
                '[qaap-oauth] Failed to remove incomplete clone workspace:',
                cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            );
        });
    }

    /**
     * Remove staging clones of `target` left behind by a crash or by a cancelled git that kept
     * writing inside the tenant worker after its cleanup ran. Recent ones may still belong to a
     * running import and are kept.
     */
    protected async removeStaleCloneStaging(target: string): Promise<void> {
        const parent = path.dirname(target);
        const prefix = this.cloneStagingPrefix(target);
        let entries: string[];
        try {
            entries = await fs.readdir(parent);
        } catch {
            return;
        }
        const cutoff = Date.now() - STALE_CLONE_STAGING_MS;
        for (const entry of entries) {
            if (!entry.startsWith(prefix)) {
                continue;
            }
            const candidate = path.join(parent, entry);
            try {
                const stat = await fs.stat(candidate);
                if (stat.mtimeMs < cutoff) {
                    await this.removeCloneStaging(candidate);
                }
            } catch {
                // Raced with another cleanup.
            }
        }
    }

    /**
     * Count on-disk git clones under the user's repos root (active repos for plan limits). Local projects
     * (`{repos root}/local/{name}`, see `resolveLocalProjectWorkspacePath`) are not GitHub repositories and never
     * count toward the limit (product decision): only `{owner}/{repo}` clones do.
     */
    protected async countActiveRepos(userLogin: string): Promise<number> {
        return (await this.listActiveRepos(userLogin)).length;
    }

    /**
     * The `owner/repo` names of the clones counted by {@link countActiveRepos}, sorted. Same rules: local projects,
     * dot-dirs, staging/trashed clones and linked worktrees never appear.
     */
    protected async listActiveRepos(userLogin: string): Promise<string[]> {
        const userRoot = resolveUserReposRoot(this.reposRoot, userLogin);
        let owners: string[] = [];
        try {
            owners = await fs.readdir(userRoot);
        } catch {
            return [];
        }
        const active: string[] = [];
        for (const owner of owners) {
            if (owner.startsWith('.') || owner === QAAP_LOCAL_PROJECTS_SEGMENT) {
                continue;
            }
            const ownerPath = path.join(userRoot, owner);
            let repos: string[] = [];
            try {
                const stat = await fs.stat(ownerPath);
                if (!stat.isDirectory()) {
                    continue;
                }
                repos = await fs.readdir(ownerPath);
            } catch {
                continue;
            }
            for (const repo of repos) {
                // Staging clones and trashed clones are not active repositories, nor are linked worktrees of a clone
                // (a `.git` file, e.g. made by the IDE's "Git: Create Worktree" next to it): same repository.
                const repoPath = path.join(ownerPath, repo);
                if (!repo.startsWith('.') && !this.isLinkedWorktreeFolder(repoPath) && await this.isGitRepository(repoPath)) {
                    active.push(`${owner}/${repo}`);
                }
            }
        }
        return active.sort();
    }

    /**
     * Display names for the repositories listed in a plan-limit refusal: the bare repo name, or `owner/repo` for
     * the ones whose name is shared by another active repository (so the user can tell them apart).
     */
    protected activeRepositoryDisplayNames(fullNames: readonly string[]): string[] {
        const repoNameCounts = new Map<string, number>();
        for (const fullName of fullNames) {
            const repoName = fullName.slice(fullName.indexOf('/') + 1);
            repoNameCounts.set(repoName, (repoNameCounts.get(repoName) ?? 0) + 1);
        }
        return fullNames.map(fullName => {
            const repoName = fullName.slice(fullName.indexOf('/') + 1);
            return (repoNameCounts.get(repoName) ?? 0) > 1 ? fullName : repoName;
        });
    }

    /**
     * Checks the plan allows one more repository for `userLogin` and reserves it for the clone at `target` until the
     * returned release runs. Checks of one user run one after another, and each counts the clones other reservations
     * still hold, so N concurrent imports can never all pass against the same count. A second import of the same
     * `target` shares its slot. Throws the plan errors of {@link assertBillingAllowsNewRepo}.
     */
    protected async reserveNewRepositorySlot(userLogin: string, target: string): Promise<() => void> {
        const key = userLogin.toLowerCase();
        const pendingByOwner = this.pendingRepositoryClones ??= new Map<string, Map<string, number>>();
        const queues = this.repositorySlotQueues ??= new Map<string, Promise<void>>();
        const reservation = (queues.get(key) ?? Promise.resolve()).then(async () => {
            const pending = pendingByOwner.get(key) ?? new Map<string, number>();
            // Read when the check runs (after the listing), so a clone that has just moved into place is counted once.
            await this.assertBillingAllowsNewRepo(userLogin, () => [...pending.keys()]
                .filter(other => other !== target)
                .map(other => this.repositoryNameOfWorkspace(userLogin, other)));
            pending.set(target, (pending.get(target) ?? 0) + 1);
            pendingByOwner.set(key, pending);
        });
        const tail = reservation.catch(() => undefined);
        queues.set(key, tail);
        void tail.then(() => {
            if (queues.get(key) === tail) {
                queues.delete(key);
            }
        });
        await reservation;
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            const pending = pendingByOwner.get(key);
            const count = (pending?.get(target) ?? 0) - 1;
            if (count > 0) {
                pending!.set(target, count);
            } else {
                pending?.delete(target);
            }
            if (pending && pending.size === 0) {
                pendingByOwner.delete(key);
            }
        };
    }

    /** `owner/repo` of a repository workspace path of `userLogin`, the form {@link listActiveRepos} returns. */
    protected repositoryNameOfWorkspace(userLogin: string, workspacePath: string): string {
        return path.relative(resolveUserReposRoot(this.reposRoot, userLogin), workspacePath).split(path.sep).join('/');
    }

    /**
     * `pendingRepositories`: `owner/repo` of this user's clones still in flight (see {@link reserveNewRepositorySlot}),
     * read after the listing. Each one counts against the plan unless the listing already has it (a clone that has
     * just moved into place but still holds its slot while it is seeded), so no repository is counted twice.
     */
    protected async assertBillingAllowsNewRepo(userLogin: string, pendingRepositories: () => readonly string[] = () => []): Promise<void> {
        if (!this.billingQuota) {
            return;
        }
        const activeRepositories = await this.listActiveRepos(userLogin);
        const active = new Set(activeRepositories.map(name => name.toLowerCase()));
        const pendingClones = new Set(pendingRepositories().map(name => name.toLowerCase()).filter(name => !active.has(name))).size;
        try {
            await this.billingQuota.assertCanAddActiveRepo(userLogin, activeRepositories.length + pendingClones);
        } catch (err) {
            if (err instanceof QaapPlanRepoLimitError) {
                // Attach what is counted so the refusal can name the repositories the user should remove.
                throw new QaapPlanRepoLimitError(err.planId, err.limit, err.message, this.activeRepositoryDisplayNames(activeRepositories));
            }
            throw err;
        }
    }

    protected respondBillingQuotaError(err: unknown, res: Response): boolean {
        if (err instanceof QaapPlanStorageLimitError) {
            // Same 403 shape as the repo cap, with the storage reason; `plan_limit` is the code newer clients read.
            res.status(403).json({
                error: QAAP_PLAN_LIMIT_CODE,
                code: QAAP_PLAN_LIMIT_CODE,
                reason: err.reason,
                planId: err.planId,
                limit: err.limit,
                message: err.message,
            });
            return true;
        }
        if (!(err instanceof QaapPlanRepoLimitError)) {
            return false;
        }
        res.status(403).json({
            error: QAAP_PLAN_REPO_LIMIT_CODE,
            code: QAAP_PLAN_LIMIT_CODE,
            reason: 'repo_limit',
            planId: err.planId,
            limit: err.limit,
            ...(err.activeRepositories !== undefined ? { activeRepositories: err.activeRepositories } : {}),
            message: err.message,
        });
        return true;
    }

    /** `target/.git` is a file: a linked worktree of another clone, not a repository of its own. */
    protected isLinkedWorktreeFolder(target: string): boolean {
        return QaapLinkedWorktree.gitEntryKindSync(target) === 'file';
    }

    protected async isGitRepository(target: string): Promise<boolean> {
        const gitPath = path.join(target, '.git');
        try {
            const stat = await fs.stat(gitPath);
            if (stat.isFile()) {
                // `gitdir:` file of a linked worktree.
                return true;
            }
            if (!stat.isDirectory()) {
                return false;
            }
            // What git itself requires of a repository directory. A delete that could not remove the
            // agent's files leaves `.git/objects` and `.git/refs/qaap` without HEAD.
            await Promise.all(['HEAD', 'objects', 'refs'].map(entry => fs.stat(path.join(gitPath, entry))));
            return true;
        } catch {
            return false;
        }
    }

    protected async pathExists(target: string): Promise<boolean> {
        try {
            await fs.access(target);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * @param options optional shared deadline (each call is additionally capped at
     * {@link gitOperationTimeoutMs}) and a cancellation signal that kills the git child.
     */
    protected runGit(args: string[], accessToken: string | undefined, cwd = this.reposRoot, options: QaapGitRunOptions = {}): Promise<void> {
        const invocation = this.resolveGitInvocation(args, cwd);
        // GitHub clone/fetch is tenant-controlled work. In hosted mode it MUST go through the
        // worker so clean/smudge filters, config helpers and repository hooks cannot execute as the
        // shared backend uid. The hooks-path override remains defense in depth inside the tenant.
        const gitArgs = [...this.supervisedGitConfig(), ...invocation.args];
        if (isQaapHostedEnvironment()) {
            if (accessToken) {
                // Tenant git runs as the agent uid in an agent-writable repository: it never gets the
                // token (doc/qaap-github-token-boundary.md). Hosted GitHub transfers use QaapHostedGitFetch/Push.
                return Promise.reject(new Error('Hosted git never receives the GitHub token.'));
            }
            return this.runTenantGit(invocation.cwd, gitArgs, false, options).then(() => undefined);
        }
        // Local dev only: the credential header travels in git's env config (GIT_CONFIG_COUNT/KEY_n/VALUE_n,
        // git >= 2.31), never in argv. Local git inherits process.env, so keep its GIT_CONFIG_COUNT entries.
        const authEnv = accessToken ? this.githubAuthEnvironment(accessToken, process.env) : {};
        return this.runLocalGit(invocation.cwd, gitArgs, false, options, authEnv).then(() => undefined);
    }

    /**
     * Git env-config entries carrying the GitHub `Authorization` extra header. Appends after any
     * `GIT_CONFIG_COUNT` entries already present in `base` so they are preserved.
     */
    protected githubAuthEnvironment(accessToken: string, base: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
        const existing = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10);
        const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
        const credential = Buffer.from(`x-access-token:${accessToken}`).toString('base64');
        return {
            GIT_CONFIG_COUNT: String(index + 1),
            [`GIT_CONFIG_KEY_${index}`]: 'http.https://github.com/.extraheader',
            [`GIT_CONFIG_VALUE_${index}`]: `AUTHORIZATION: basic ${credential}`,
        };
    }

    /**
     * `-c` options of every git this endpoint runs. Hooks and fsmonitor are off; auto maintenance
     * (`git fetch`/`git commit` run `git maintenance run --auto`, detached by default since git 2.48)
     * stays in the foreground, so it is bounded by the same deadline and the repository is quiescent
     * once the awaited git exits.
     */
    protected supervisedGitConfig(): string[] {
        return [
            '-c', 'core.hooksPath=/dev/null',
            '-c', 'core.fsmonitor=false',
            '-c', 'maintenance.autoDetach=false',
            '-c', 'gc.autoDetach=false',
        ];
    }

    protected runGitOutput(args: string[], cwd = this.reposRoot, options: QaapGitRunOptions = {}): Promise<string> {
        const invocation = this.resolveGitInvocation(args, cwd);
        const gitArgs = [...this.supervisedGitConfig(), ...invocation.args];
        if (isQaapHostedEnvironment()) {
            return this.runTenantGit(invocation.cwd, gitArgs, true, options).then(output => output.trim());
        }
        return this.runLocalGit(invocation.cwd, gitArgs, true, options).then(output => output.trim());
    }

    /** Absolute deadline for one git call: the per-operation cap, or the shared deadline if sooner. */
    protected resolveGitDeadline(deadline: number | undefined, operationTimeoutMs = this.gitOperationTimeoutMs): number {
        const capped = Date.now() + operationTimeoutMs;
        return deadline === undefined ? capped : Math.min(capped, deadline);
    }

    protected gitCancelledError(): Error {
        return new Error('Git operation cancelled: the request was closed.');
    }

    /**
     * Abort signal that fires when the client (browser, or the tenant proxy after its 504) closes
     * the connection before this response was sent, so long git work is not left running.
     */
    protected abortOnResponseClose(res: Response): AbortSignal {
        const controller = new AbortController();
        res.once('close', () => {
            if (!res.writableFinished) {
                controller.abort();
            }
        });
        return controller.signal;
    }

    protected gitTimeoutError(): Error {
        return new Error(`Git operation timed out after ${Math.ceil(this.gitOperationTimeoutMs / 1000)} seconds`);
    }

    /** Spawn the non-hosted git child; a seam so tests can substitute a long-running process. */
    protected spawnLocalGit(cwd: string, gitArgs: readonly string[], captureStdout: boolean, env?: NodeJS.ProcessEnv): ChildProcess {
        return spawn('git', [...gitArgs], { cwd, env, stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'] });
    }

    /**
     * Non-hosted git (local dev): same deadline semantics as the tenant worker path. `extraEnv`
     * (credential env config) is layered over the process env minus backend-only secrets.
     */
    protected runLocalGit(
        cwd: string,
        gitArgs: readonly string[],
        captureStdout: boolean,
        options: QaapGitRunOptions = {},
        extraEnv: NodeJS.ProcessEnv = {},
    ): Promise<string> {
        const { signal } = options;
        const effectiveDeadline = this.resolveGitDeadline(options.deadline, options.operationTimeoutMs);
        if (signal?.aborted) {
            return Promise.reject(this.gitCancelledError());
        }
        if (effectiveDeadline <= Date.now()) {
            return Promise.reject(this.gitTimeoutError());
        }
        return new Promise((resolve, reject) => {
            // Always an explicit env without backend-only secrets (git may run repo-defined helpers).
            const env = qaapGitReadEnv(process.env, Object.keys(extraEnv).length > 0 ? extraEnv : undefined);
            const child = this.spawnLocalGit(cwd, gitArgs, captureStdout, env);
            let stdout = '';
            let stderr = '';
            let settled = false;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            const onAbort = (): void => complete(() => {
                child.kill();
                reject(this.gitCancelledError());
            });
            const complete = (callback: () => void): void => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timeout) {
                    clearTimeout(timeout);
                }
                signal?.removeEventListener('abort', onAbort);
                callback();
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            child.stdout?.on('data', chunk => {
                stdout += String(chunk);
            });
            child.stderr?.on('data', chunk => {
                const text = String(chunk);
                stderr += text;
                options.onStderr?.(text);
            });
            child.on('error', err => complete(() => reject(err)));
            child.on('close', code => {
                complete(() => {
                    if (code === 0) {
                        resolve(stdout);
                    } else {
                        reject(new Error(summarizeGitFailure(stderr, code)));
                    }
                });
            });
            timeout = setTimeout(() => {
                complete(() => {
                    child.kill();
                    reject(this.gitTimeoutError());
                });
            }, effectiveDeadline - Date.now());
        });
    }

    /** Extract a host-side `-C` into the worker cwd so Docker argv never receives an unmapped path. */
    protected resolveGitInvocation(args: readonly string[], cwd: string): { cwd: string; args: string[] } {
        const copy = [...args];
        const index = copy.indexOf('-C');
        if (index >= 0 && typeof copy[index + 1] === 'string') {
            return {
                cwd: copy[index + 1],
                args: [...copy.slice(0, index), ...copy.slice(index + 2)],
            };
        }
        return { cwd, args: copy };
    }

    /**
     * Execute git with a minimal environment and a fail-closed tenant worker in hosted mode. This git
     * runs as the agent uid: it never receives a credential.
     */
    protected async runTenantGit(
        cwd: string,
        args: readonly string[],
        captureStdout: boolean,
        options: QaapGitRunOptions = {},
    ): Promise<string> {
        if (!this.tenantProcess) {
            throw new Error('Hosted GitHub repository operations are unavailable: the tenant worker is not bound.');
        }
        const baseEnv: NodeJS.ProcessEnv = {
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
        };
        for (const key of ['PATH', 'DOCKER_HOST', 'LANG', 'LC_ALL']) {
            const value = process.env[key];
            if (value) {
                baseEnv[key] = value;
            }
        }
        // One deadline covers preparing the tenant worker (Docker ensure can hang) and git itself.
        const { signal } = options;
        const deadline = this.resolveGitDeadline(options.deadline, options.operationTimeoutMs);
        const timeoutError = (): Error => this.gitTimeoutError();
        if (signal?.aborted) {
            throw this.gitCancelledError();
        }
        if (deadline <= Date.now()) {
            throw timeoutError();
        }
        const prepared = this.tenantProcess.spawnArgvPreparedAsync('git', args, {
            cwd,
            env: this.tenantProcess.resolveProcessEnv(cwd, baseEnv),
            stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'pipe'],
            detached: true,
        });
        let prepareTimer: ReturnType<typeof setTimeout> | undefined;
        let prepareAbandoned = false;
        let onPrepareAbort: (() => void) | undefined;
        // A worker that finishes preparing after we gave up must not run git unsupervised.
        prepared.then(late => {
            if (prepareAbandoned) {
                late.kill();
            }
        }, () => undefined);
        const child = await Promise.race([
            prepared,
            new Promise<never>((_, reject) => {
                prepareTimer = setTimeout(() => {
                    prepareAbandoned = true;
                    reject(new Error(`${timeoutError().message} while starting the tenant worker`));
                }, deadline - Date.now());
                onPrepareAbort = () => {
                    prepareAbandoned = true;
                    reject(this.gitCancelledError());
                };
                signal?.addEventListener('abort', onPrepareAbort, { once: true });
            }),
        ]).finally(() => {
            clearTimeout(prepareTimer);
            if (onPrepareAbort) {
                signal?.removeEventListener('abort', onPrepareAbort);
            }
        });
        return new Promise((resolve, reject) => {
            let stdout = '';
            let stderr = '';
            let settled = false;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            const onAbort = (): void => {
                child.kill();
                complete(() => reject(this.gitCancelledError()));
            };
            const complete = (callback: () => void): void => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timeout) {
                    clearTimeout(timeout);
                }
                signal?.removeEventListener('abort', onAbort);
                callback();
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            const collect = (target: 'stdout' | 'stderr', chunk: unknown): void => {
                if (settled) {
                    return;
                }
                const value = String(chunk);
                if (target === 'stdout') {
                    stdout += value;
                } else {
                    stderr += value;
                    options.onStderr?.(value);
                }
                if (stdout.length + stderr.length > GIT_MAX_OUTPUT) {
                    child.kill();
                    complete(() => reject(new Error(`Git output exceeded ${GIT_MAX_OUTPUT} bytes.`)));
                }
            };
            child.stdout?.on('data', chunk => collect('stdout', chunk));
            child.stderr?.on('data', chunk => collect('stderr', chunk));
            child.on('error', error => complete(() => reject(error)));
            child.on('close', code => complete(() => {
                if (code === 0) {
                    resolve(stdout);
                } else {
                    reject(new Error(summarizeGitFailure(stderr, code)));
                }
            }));
            timeout = setTimeout(() => {
                child.kill();
                complete(() => reject(timeoutError()));
            }, Math.max(0, deadline - Date.now()));
        });
    }

    /**
     * Without OAuth credentials there is no configured public URL: send the user back to the app root with a
     * reason code instead of a bare 503. The target is relative to the request path so an app served under a
     * base path (router mount or reverse-proxy prefix) lands on its own root, not the host's `/`.
     */
    protected redirectOAuthNotConfigured(req: Request, res: Response): void {
        const depth = Math.max(0, (req.path ?? '').split('/').filter(segment => segment.length > 0).length - 1);
        const appRoot = depth > 0 ? '../'.repeat(depth) : './';
        res.redirect(302, `${appRoot}?qaap_oauth_error=1&qaap_oauth_reason=not_configured#${THEIA_EMPTY_WINDOW_HASH}`);
    }

    protected redirectAfterOAuth(res: Response, publicUrl: string, success: boolean, reason?: string): void {
        const target = new URL(publicUrl + '/');
        if (success) {
            target.searchParams.set('qaap_oauth', 'github');
        } else {
            target.searchParams.set('qaap_oauth_error', '1');
            if (reason) {
                target.searchParams.set('qaap_oauth_reason', reason.slice(0, 200));
            }
        }
        // Theia restores the most recent workspace when there is no hash. Use
        // the explicit empty-window hash to avoid reopening a stale workspace.
        res.redirect(302, `${target.toString()}#${THEIA_EMPTY_WINDOW_HASH}`);
    }

    protected isSecurePublicUrl(publicUrl: string): boolean {
        return publicUrl.startsWith('https://');
    }

    /** Adds a cookie next to the session cookie `setSessionCookie` already set (Express `append`; best effort elsewhere). */
    protected appendSetCookie(res: Response, cookie: string): void {
        if (typeof res.append === 'function') {
            res.append('Set-Cookie', cookie);
        }
    }

    protected oauthReturnToCookieFlags(): string {
        const config = readQaapGithubOAuthConfig();
        const secure = config?.publicUrl.startsWith('https://') ? '; Secure' : '';
        return `Path=/qaap/oauth; HttpOnly; SameSite=Lax${secure}`;
    }

    /** The page a sign-in started from the desktop link page returns to; re-validated, never trusted as stored. */
    protected readOAuthReturnTo(req: Request): string | undefined {
        const cookieHeader = typeof req.headers?.cookie === 'string' ? req.headers.cookie : '';
        for (const part of cookieHeader.split(';')) {
            const [name, ...rest] = part.trim().split('=');
            if (name === QAAP_OAUTH_RETURN_TO_COOKIE) {
                try {
                    return sanitizeQaapOAuthReturnTo(decodeURIComponent(rest.join('=')));
                } catch {
                    return undefined;
                }
            }
        }
        return undefined;
    }

    protected sessionCookieFlags(): string {
        const config = readQaapGithubOAuthConfig();
        const secure = config?.publicUrl.startsWith('https://') ? '; Secure' : '';
        return `Path=/; HttpOnly; SameSite=Lax${secure}`;
    }

    protected setSessionCookie(res: Response, sessionId: string): void {
        const maxAge = 30 * 24 * 60 * 60;
        res.setHeader(
            'Set-Cookie',
            `${QAAP_AUTH_SESSION_COOKIE}=${encodeURIComponent(sessionId)}; ${this.sessionCookieFlags()}; Max-Age=${maxAge}`
        );
    }

    protected clearSessionCookie(res: Response): void {
        res.setHeader(
            'Set-Cookie',
            `${QAAP_AUTH_SESSION_COOKIE}=; ${this.sessionCookieFlags()}; Max-Age=0`
        );
    }
}

/** Runs one git command in a freshly created project folder; rejects with git's own message. */
function runLocalProjectGit(cwd: string, args: string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        execFile('git', args, { cwd, env: qaapGitReadEnv(), timeout: 30_000 }, (error, _stdout, stderr) => {
            if (error) {
                reject(new Error(stderr.trim() || error.message));
                return;
            }
            resolve();
        });
    });
}
