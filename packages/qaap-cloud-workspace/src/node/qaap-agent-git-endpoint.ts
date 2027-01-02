// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { newPublicationWatch } from './qaap-agent-conversation-store-task-pr';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { json } from 'body-parser';
import { QAAP_TENANT_LOGIN_ENV, isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_GIT_PUSH_PULL_REQUEST_API_PATH,
    type QaapGitPushPullRequestResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { isTaskPullRequestFinished } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import {
    createGithubPullRequest,
    fetchGithubPullRequestRecord,
    fetchGithubPullRequestsForHead,
    fetchGithubRepository,
    pickGithubOpenPullRequestNumber,
    type GithubPullRequestHeadCandidate,
    type QaapGithubPullRequestRecord,
} from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapGithubOwnerTokenCache } from '@theia/qaap-shared-core/lib/node/qaap-github-owner-token-cache';
import { QaapGithubSessionStore } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import { QaapHostedGitPush } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-push';
import { QaapHostedProjectResolver, type QaapHostedProject, type QaapHostedProjectGit } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import {
    QAAP_AGENT_GIT_API_PATH,
    QAAP_AGENT_GIT_ROUTES,
    QAAP_AGENT_GIT_TOKEN_HEADER,
    isProtectedDefaultBranch,
    isQaapAgentGitCliEnabled,
    parseQaapAgentGitPrRequest,
    type QaapAgentGitPrResponse,
    type QaapAgentGitPushResponse,
} from '../common/qaap-agent-git-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

const BODY_LIMIT = '128kb';
const LOCAL_GIT_TIMEOUT_MS = 15_000;
const MAX_USER_PR_TITLE_CHARS = 256;
const MAX_USER_PR_BODY_CHARS = 65_536;

/** Who asks for a sealed push: an agent task (`qaaq-git`) or the signed-in user (Work Hub "Push & create PR"). */
export interface QaapGitPushCaller {
    /** Conversation the pull request is recorded on (`linkedPullRequest`). */
    readonly conversationId?: string;
    readonly ownerLogin: string;
    readonly cwd: string;
    /** The user's own session token; without it the owner's token is resolved on the backend (agents). */
    readonly githubToken?: string;
}

export interface QaapAgentGitCaller extends QaapGitPushCaller {
    readonly taskId: string;
}

/**
 * Why a push or pull request was refused, so the user route answers with its own localized message (the agent CLI
 * keeps the English one it was thrown with).
 */
type QaapAgentGitErrorReason =
    | 'no-github-project'
    | 'protected-branch'
    | 'not-configured'
    | 'github-sign-in'
    | 'no-commit'
    | 'no-default-branch'
    | 'github-session-expired'
    | 'github-refused'
    | 'github-failed';

class QaapAgentGitError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly reason?: QaapAgentGitErrorReason,
        readonly branch?: string,
        /** What GitHub answered, for a `github-refused` / `github-failed` error. */
        readonly detail?: string,
    ) {
        super(message);
    }
}

/** What {@link QaapAgentGitEndpoint.preparePush} resolved for a push. */
interface QaapPreparedPush {
    readonly token: string;
    readonly project: QaapHostedProject;
    readonly branch: string;
    readonly sha: string;
    readonly url: string;
    readonly defaultBranch: string | undefined;
}

/** A pull request {@link QaapAgentGitEndpoint.openPullRequest} opened (or found already open). */
interface QaapOpenedPullRequest {
    readonly base: string;
    readonly number: number;
    readonly url: string;
    readonly draft: boolean;
    readonly existing: boolean;
    /** Title GitHub has for a pull request that was already open. */
    readonly title?: string;
}

/** The conversation's open task pull request, returned instead of pushing and opening another one for the same tree. */
interface QaapReusedTaskPullRequest {
    readonly number: number;
    readonly url: string;
    readonly title: string;
    readonly branch: string;
    readonly base: string;
}

/**
 * Sealed backend endpoint for the `qaaq-git` agent CLI (`POST /qaap/api/agent-git/push` and
 * `POST /qaap/api/agent-git/pr`).
 *
 * Security boundary (doc/qaap-github-token-boundary.md):
 * - Agents present a per-task `git`-scoped token (0600 file), never a GitHub token.
 * - Repository destination is resolved strictly from backend state (`QaapHostedProjectResolver`),
 *   never from agent-writable `.git/config` or request parameters.
 * - Pushes refuse detached HEAD, `main`, `master`, or the repository's default branch, and never
 *   force-push (`force: false`).
 * - Read-only (`plan`) turns and one-shot calls are refused.
 *
 * `POST /qaap/api/git-review/push-pull-request` is the same push + PR for the signed-in user (the Work Hub
 * "Push & create PR" action): authenticated by the user session, limited to a repository root the user owns,
 * with the same destination resolution and default-branch refusal.
 */
@injectable()
export class QaapAgentGitEndpoint implements BackendApplicationContribution {

    @inject(QaapToolGateTokenService)
    protected readonly tokens: QaapToolGateTokenService;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapHostedGitPush) @optional()
    protected readonly hostedPush: QaapHostedGitPush | undefined;

    @inject(QaapHostedProjectResolver) @optional()
    protected readonly projectResolver: QaapHostedProjectResolver | undefined;

    @inject(QaapGithubSessionStore) @optional()
    protected readonly sessions: QaapGithubSessionStore | undefined;

    @inject(QaapGithubOwnerTokenCache) @optional()
    protected readonly ownerTokens: QaapGithubOwnerTokenCache | undefined;

    /** User-session auth and repository ownership for the user route. */
    @inject(QaapGithubAuthGuard) @optional()
    protected readonly auth: QaapGithubAuthGuard | undefined;

    configure(app: Application): void {
        app.post(`${QAAP_AGENT_GIT_API_PATH}${QAAP_AGENT_GIT_ROUTES.push}`, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handlePush(req, res).catch(error => this.sendError(res, error));
        });
        app.post(`${QAAP_AGENT_GIT_API_PATH}${QAAP_AGENT_GIT_ROUTES.pr}`, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handlePr(req, res).catch(error => this.sendError(res, error));
        });
        app.post(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH, json({ limit: BODY_LIMIT }), (req, res) => {
            void this.handleUserPushPullRequest(req, res).catch(error => this.sendError(res, error));
        });
    }

    protected async handlePush(req: Request, res: Response): Promise<void> {
        const caller = this.authenticateAgent(req);
        const { token, project, branch, sha, url } = await this.preparePush(caller);
        await this.executeSealedPush(caller, project, branch, sha, url, token);
        const payload: QaapAgentGitPushResponse = {
            ok: true,
            owner: project.owner,
            repo: project.repo,
            branch,
            sha,
            remoteUrl: url,
            pushedTo: `${project.owner}/${project.repo}@${branch}`,
        };
        res.json(payload);
    }

    protected async handlePr(req: Request, res: Response): Promise<void> {
        const caller = this.authenticateAgent(req);
        const parsed = parseQaapAgentGitPrRequest(req.body);
        if (!parsed.ok) {
            throw new QaapAgentGitError(400, parsed.message);
        }
        const prepared = await this.preparePush(caller);
        const opened = await this.openPullRequest(caller, prepared, parsed.value);
        const payload: QaapAgentGitPrResponse = {
            ok: true,
            owner: prepared.project.owner,
            repo: prepared.project.repo,
            branch: prepared.branch,
            base: opened.base,
            number: opened.number,
            url: opened.url,
            title: parsed.value.title,
            draft: opened.draft,
        };
        res.json(payload);
    }

    /**
     * The signed-in user's "Push & create PR": pushes the current branch of a repository root they own and opens a
     * pull request into the default branch, titled with the last commit's subject. An already open pull request of
     * the branch is returned instead of failing.
     */
    protected async handleUserPushPullRequest(req: Request, res: Response): Promise<void> {
        const caller = this.authenticateUser(req, res);
        if (!caller) {
            return;
        }
        const requestedBody = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
        // Only an explicit `true` opens a draft; anything else keeps the normal pull request.
        const draft = req.body?.draft === true;
        try {
            const prepared = await this.preparePush(caller);
            // The task already has an open pull request with this very tree: nothing new to push or open.
            const reused = await this.findReusableTaskPullRequest(caller, prepared);
            if (reused) {
                const payload: QaapGitPushPullRequestResponse = {
                    ok: true,
                    owner: prepared.project.owner,
                    repo: prepared.project.repo,
                    branch: reused.branch,
                    base: reused.base,
                    number: reused.number,
                    url: reused.url,
                    title: reused.title,
                    existing: true,
                };
                res.json(payload);
                return;
            }
            const commit = await this.readLastCommitMessage(caller.cwd);
            const title = (commit.subject || prepared.branch).slice(0, MAX_USER_PR_TITLE_CHARS);
            const opened = await this.openPullRequest(caller, prepared, {
                title,
                body: (requestedBody || commit.body).slice(0, MAX_USER_PR_BODY_CHARS),
                draft,
                push: true,
            }, { reuseOpenPullRequest: true });
            const payload: QaapGitPushPullRequestResponse = {
                ok: true,
                owner: prepared.project.owner,
                repo: prepared.project.repo,
                branch: prepared.branch,
                base: opened.base,
                number: opened.number,
                url: opened.url,
                title: opened.title ?? title,
                ...(opened.existing ? { existing: true } : {}),
                ...(opened.draft ? { draft: true } : {}),
            };
            res.json(payload);
        } catch (error) {
            throw this.toUserPushError(error);
        }
    }

    /**
     * The signed-in caller of the user route, or `undefined` once a 403 was sent for a root they do not own.
     * A conversation id is only kept when the conversation belongs to the caller.
     */
    protected authenticateUser(req: Request, res: Response): QaapGitPushCaller | undefined {
        if (!this.auth) {
            throw new QaapAgentGitError(503, nls.localize('theia/qaap/gitPushPr/notConfigured',
                'Pushing and creating pull requests is not available on this server.'), 'not-configured');
        }
        const ctx = this.auth.authenticate(req);
        const login = this.auth.resolveUserLogin(ctx);
        if (!login) {
            throw new QaapAgentGitError(401, nls.localize('theia/qaap/gitPushPr/signIn', 'Sign in to Qaap to push branches and open pull requests.'));
        }
        const raw = typeof req.body?.root === 'string' ? req.body.root.trim() : '';
        const root = raw && path.isAbsolute(raw) ? path.resolve(raw) : '';
        if (!root) {
            throw new QaapAgentGitError(400, nls.localize('theia/qaap/gitPushPr/noProject',
                'No project folder was given for the pull request. Open the project and try again.'));
        }
        if (!this.isDirectory(root)) {
            throw new QaapAgentGitError(410, nls.localize('theia/qaap/gitPushPr/projectGone',
                'The project folder of this conversation no longer exists (its worktree may have been removed), so there is nothing to push.'));
        }
        if (!this.auth.assertWorkspacePathOwned(req, res, root, 'git_review')) {
            return undefined;
        }
        const rawConversationId = typeof req.body?.conversationId === 'string' ? req.body.conversationId.trim() : '';
        let conversationId: string | undefined;
        if (rawConversationId) {
            const conversation = this.store.get(rawConversationId, { compact: true });
            if (conversation?.ownerLogin && conversation.ownerLogin.toLowerCase() !== login.toLowerCase()) {
                throw new QaapAgentGitError(403, nls.localize('theia/qaap/gitPushPr/conversationNotYours',
                    'This conversation belongs to another account, so its pull request cannot be created from here.'));
            }
            conversationId = conversation ? rawConversationId : undefined;
        }
        const githubToken = ctx.kind === 'authenticated' && ctx.session.user.provider === 'github' && ctx.session.accessToken
            ? ctx.session.accessToken
            : undefined;
        return { ownerLogin: login, cwd: root, conversationId, githubToken };
    }

    /**
     * User-facing status and localized message for any failure of the user route; the agent CLI keeps the raw English
     * ones. An error thrown here already carries its localized message (no reason, or one handled below).
     */
    protected toUserPushError(error: unknown): QaapAgentGitError {
        if (!(error instanceof QaapAgentGitError)) {
            return new QaapAgentGitError(500, nls.localize('theia/qaap/gitPushPr/failed', 'Could not push and create the pull request: {0}',
                error instanceof Error && error.message ? error.message : String(error)));
        }
        switch (error.reason) {
            case 'no-github-project':
                return new QaapAgentGitError(422, nls.localize(
                    'theia/qaap/gitPushPr/noGithubRepository',
                    'This project is not connected to a GitHub repository (it is a local project or was not cloned from GitHub), so there is nowhere to push. Publish it to GitHub first, then create the pull request.',
                ), error.reason);
            case 'protected-branch': {
                const message = !error.branch || error.branch === 'HEAD'
                    ? nls.localize(
                        'theia/qaap/gitPushPr/detachedHead',
                        'No branch is checked out (detached HEAD). Use "Create Branch & Commit" to put these changes on a branch, then push and create the pull request.',
                    )
                    : nls.localize(
                        'theia/qaap/gitPushPr/defaultBranch',
                        'You are on the default branch "{0}", and a pull request needs its own branch. Use "Create Branch & Commit" to move these changes to a new branch, then push and create the pull request.',
                        error.branch,
                    );
                return new QaapAgentGitError(409, message, error.reason, error.branch);
            }
            case 'not-configured':
                return new QaapAgentGitError(503, nls.localize('theia/qaap/gitPushPr/notConfigured',
                    'Pushing and creating pull requests is not available on this server.'), error.reason);
            case 'github-sign-in':
                return new QaapAgentGitError(401, nls.localize('theia/qaap/gitPushPr/githubSignIn',
                    'Sign in with GitHub in Qaap to push branches and open pull requests.'), error.reason);
            case 'github-session-expired':
                return new QaapAgentGitError(401, nls.localize('theia/qaap/gitPushPr/githubSessionExpired',
                    'Your GitHub session expired or was rejected. Sign in with GitHub in Qaap again, then retry.'), error.reason);
            case 'no-commit':
                return new QaapAgentGitError(400, nls.localize('theia/qaap/gitPushPr/noCommit',
                    'Could not read the current branch or commit. Commit your changes on a branch first.'), error.reason);
            case 'no-default-branch':
                return new QaapAgentGitError(400, nls.localize('theia/qaap/gitPushPr/noDefaultBranch',
                    'Could not tell which branch the pull request should go into: the repository\'s default branch is unknown.'), error.reason);
            case 'github-refused':
                return new QaapAgentGitError(error.status, nls.localize('theia/qaap/gitPushPr/githubRefused',
                    'GitHub refused the request: {0}', error.detail ?? ''), error.reason);
            case 'github-failed':
                return new QaapAgentGitError(error.status, nls.localize('theia/qaap/gitPushPr/githubFailed',
                    'GitHub could not complete the push or pull request: {0}', error.detail ?? ''), error.reason);
            default:
                // Thrown by this route with a localized message already.
                return error;
        }
    }

    /**
     * The caller's conversation has an open task pull request (`qaap/task/<id>`) whose head holds the same tree as the checkout's
     * HEAD: that one is returned, so the user does not get a second pull request for the same change. Any other case (another tree,
     * an object this checkout lacks, GitHub unreachable or saying it is no longer open) returns `undefined` and keeps the normal path.
     */
    protected async findReusableTaskPullRequest(caller: QaapGitPushCaller, prepared: QaapPreparedPush): Promise<QaapReusedTaskPullRequest | undefined> {
        if (!caller.conversationId) {
            return undefined;
        }
        const pr = this.store.get(caller.conversationId)?.taskPullRequest;
        const { owner, repo } = prepared.project;
        if (!pr?.number || !pr.headSha || !pr.baseBranch || isTaskPullRequestFinished(pr)
            || pr.owner.toLowerCase() !== owner.toLowerCase() || pr.repo.toLowerCase() !== repo.toLowerCase()) {
            return undefined;
        }
        // Trees, not commits: the same change under another commit id is still the same pull request content.
        const [headTree, prTree] = await Promise.all([prepared.sha, pr.headSha].map(sha => this.runReadOnlyGit(caller.cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`])
            .then(tree => tree.trim(), () => undefined)));
        if (!headTree || headTree !== prTree) {
            return undefined;
        }
        let pull: QaapGithubPullRequestRecord;
        try {
            pull = await this.fetchPullRequestRecord(prepared.token, owner, repo, pr.number);
        } catch {
            return undefined;
        }
        const base = pull.baseRef ?? pr.baseBranch;
        // Someone may have pushed to it since Qaap recorded `headSha`: its content is then not the tree compared above.
        if (pull.merged || pull.state !== 'open' || pull.headRef !== pr.branch || pull.headSha !== pr.headSha) {
            return undefined;
        }
        return { number: pr.number, url: pull.url, title: pull.title ?? '', branch: pr.branch, base };
    }

    protected fetchPullRequestRecord(token: string, owner: string, repo: string, pullNumber: number): Promise<QaapGithubPullRequestRecord> {
        return fetchGithubPullRequestRecord(token, owner, repo, pullNumber);
    }

    /**
     * Pushes (when asked) and opens the pull request of a prepared push, and records it on the caller's
     * conversation. With `reuseOpenPullRequest`, a branch that already has an open pull request returns it.
     */
    protected async openPullRequest(
        caller: QaapGitPushCaller,
        prepared: QaapPreparedPush,
        input: { readonly title: string; readonly body: string; readonly base?: string; readonly draft: boolean; readonly push: boolean },
        options: { readonly reuseOpenPullRequest?: boolean } = {},
    ): Promise<QaapOpenedPullRequest> {
        const { token, project, branch, sha, url, defaultBranch } = prepared;
        const base = input.base ?? defaultBranch ?? await this.resolveLocalDefaultBranch(caller.cwd, branch);
        if (!base) {
            throw new QaapAgentGitError(400, 'Could not determine the repository default branch. Pass --base <branch>.', 'no-default-branch');
        }
        if (base.toLowerCase() === branch.toLowerCase()) {
            throw new QaapAgentGitError(400, `Cannot open a pull request from "${branch}" into itself.`, 'protected-branch', branch);
        }
        if (input.push) {
            await this.executeSealedPush(caller, project, branch, sha, url, token);
        }
        let opened: QaapOpenedPullRequest;
        try {
            const pr = await this.createPullRequest(token, {
                owner: project.owner,
                repo: project.repo,
                title: input.title,
                head: branch,
                base,
                body: input.body,
                draft: input.draft,
            });
            opened = { base, number: pr.number, url: pr.url, draft: pr.draft, existing: false };
        } catch (error) {
            // Only an OPEN pull request of this head is reused; a closed or merged one leaves the creation error.
            const existing = options.reuseOpenPullRequest && (error as { status?: number })?.status === 422
                ? await this.findOpenPullRequestNumber(token, project.owner, project.repo, branch).catch(() => undefined)
                : undefined;
            if (existing === undefined) {
                throw this.mapGithubError(caller.ownerLogin, error, 'Failed to create GitHub pull request');
            }
            const record = await this.fetchPullRequestRecord(token, project.owner, project.repo, existing).catch(() => undefined);
            opened = {
                base: record?.baseRef ?? base, number: existing, url: `https://github.com/${project.owner}/${project.repo}/pull/${existing}`,
                draft: record?.draft ?? false, existing: true, title: record?.title,
            };
        }
        if (caller.conversationId) {
            const updated = this.store.update(caller.conversationId, {
                linkedPullRequest: {
                    owner: project.owner,
                    repo: project.repo,
                    number: opened.number,
                    branch,
                    title: opened.title ?? input.title,
                    state: 'open',
                    draft: opened.draft,
                },
            });
            if (updated?.linkedPullRequest) {
                const watch = newPublicationWatch(updated, updated.linkedPullRequest);
                if (watch) {
                    this.store.recordPullRequestWatch(caller.conversationId, watch);
                }
            }
        }
        return opened;
    }

    protected authenticateAgent(req: Request): QaapAgentGitCaller {
        const env = this.env();
        if (!isQaapAgentGitCliEnabled(env)) {
            throw new QaapAgentGitError(404, 'Agent git helper is disabled on this server.');
        }
        let ownerCheck: { readonly expectedOwner: string | undefined } | undefined;
        if (isQaapTenantBackendMode(env)) {
            const tenantLogin = env[QAAP_TENANT_LOGIN_ENV]?.trim();
            if (!tenantLogin) {
                throw new QaapAgentGitError(403, 'This tenant backend does not know its tenant.');
            }
            ownerCheck = { expectedOwner: tenantLogin };
        }
        const auth = this.tokens.authorize(req.header(QAAP_AGENT_GIT_TOKEN_HEADER), 'git', ownerCheck);
        if (!auth.ok) {
            throw auth.reason === 'invalid'
                ? new QaapAgentGitError(401, 'Invalid or expired agent git token.')
                : new QaapAgentGitError(403, auth.reason === 'scope' ? 'This task does not have git push permission.' : 'Token belongs to another tenant.');
        }
        if (auth.grant.oneShot || !auth.grant.owner) {
            throw new QaapAgentGitError(403, 'Git push and PR creation require a signed-in user task.');
        }
        const task = this.store.findTaskById(auth.grant.taskId);
        if (!task) {
            throw new QaapAgentGitError(403, 'Git token is not attached to an active task.');
        }
        if (task.readOnlyWorkspace === true) {
            throw new QaapAgentGitError(403, 'Read-only (plan) turns cannot push branches or create pull requests.');
        }
        const turn = this.store.taskToConversation.get(auth.grant.taskId);
        return {
            taskId: auth.grant.taskId,
            conversationId: turn?.conversationId,
            ownerLogin: auth.grant.owner,
            cwd: task.cwd,
        };
    }

    protected async preparePush(caller: QaapGitPushCaller): Promise<QaapPreparedPush> {
        if (!this.hostedPush || !this.projectResolver) {
            throw new QaapAgentGitError(503, 'Sealed GitHub push is not configured on this server.', 'not-configured');
        }
        const token = caller.githubToken ?? this.resolveOwnerToken(caller.ownerLogin);
        if (!token) {
            throw new QaapAgentGitError(401, 'GitHub sign-in required. Sign in with GitHub in Qaap to push branches or open pull requests.', 'github-sign-in');
        }
        const git: QaapHostedProjectGit = (cwd, args) => this.runReadOnlyGit(cwd, args);
        const project = await this.projectResolver.resolve(caller.ownerLogin, caller.cwd, git);
        if (!project) {
            throw new QaapAgentGitError(403, 'Sealed push only targets the project\'s own GitHub repository clone or worktree.', 'no-github-project');
        }
        let branch: string;
        let sha: string;
        try {
            branch = (await this.runReadOnlyGit(caller.cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
            sha = (await this.runReadOnlyGit(caller.cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        } catch {
            throw new QaapAgentGitError(400, 'Could not read current git branch or commit. Make a commit on a feature branch first.', 'no-commit');
        }
        if (isProtectedDefaultBranch(branch)) {
            throw new QaapAgentGitError(400, `Direct push to "${branch}" is refused. Create and switch to a feature branch first.`, 'protected-branch', branch);
        }
        let defaultBranch: string | undefined;
        try {
            const repoMeta = await this.fetchRepositoryMeta(token, project.owner, project.repo);
            defaultBranch = repoMeta.defaultBranch;
        } catch (error) {
            if ((error as { status?: number }).status === 401) {
                throw this.mapGithubError(caller.ownerLogin, error, 'GitHub sign-in required');
            }
            // Non-401 metadata errors fall back to the built-in main/master guard for push.
        }
        if (isProtectedDefaultBranch(branch, defaultBranch)) {
            throw new QaapAgentGitError(400, `Direct push to default branch "${branch}" is refused. Create and switch to a feature branch first.`, 'protected-branch', branch);
        }
        const url = `https://github.com/${project.owner}/${project.repo}.git`;
        return { token, project, branch, sha, url, defaultBranch };
    }

    protected async executeSealedPush(
        caller: QaapGitPushCaller,
        project: QaapHostedProject,
        branch: string,
        sha: string,
        url: string,
        token: string,
    ): Promise<void> {
        try {
            await this.hostedPush!.push({
                objectsDirectory: project.objectsDirectory,
                url,
                sha,
                ref: `refs/heads/${branch}`,
                token,
                force: false,
            });
        } catch (error) {
            throw this.mapGithubError(caller.ownerLogin, error, 'GitHub push failed');
        }
        // Keep local remote tracking ref in sync (best-effort, no token).
        await this.runReadOnlyGit(caller.cwd, ['update-ref', `refs/remotes/origin/${branch}`, sha]).catch(() => undefined);
    }

    /**
     * The default branch as the local clone knows it, for when GitHub's repository metadata is unavailable:
     * `refs/remotes/origin/HEAD`, else the first existing `origin/main` / `origin/master` / local `main` /
     * `master`. The result only picks the pull request's base (the agent may pass any `--base` anyway), so
     * reading these agent-writable refs grants nothing.
     */
    protected async resolveLocalDefaultBranch(cwd: string, currentBranch: string): Promise<string | undefined> {
        const valid = (name: string | undefined): string | undefined => {
            const trimmed = name?.trim();
            return trimmed && /^[A-Za-z0-9._/+-]+$/.test(trimmed) && !trimmed.startsWith('-')
                && trimmed.toLowerCase() !== currentBranch.toLowerCase() ? trimmed : undefined;
        };
        const originHead = await this.runReadOnlyGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).catch(() => '');
        const fromOriginHead = valid(originHead.trim().replace(/^origin\//, ''));
        if (fromOriginHead) {
            return fromOriginHead;
        }
        for (const [ref, name] of [
            ['refs/remotes/origin/main', 'main'],
            ['refs/remotes/origin/master', 'master'],
            ['refs/heads/main', 'main'],
            ['refs/heads/master', 'master'],
        ] as const) {
            const exists = await this.runReadOnlyGit(cwd, ['show-ref', '--verify', '--quiet', ref]).then(() => true, () => false);
            if (exists && valid(name)) {
                return name;
            }
        }
        return undefined;
    }

    protected resolveOwnerToken(ownerLogin: string): string | undefined {
        if (isQaapTenantBackendMode(this.env())) {
            return this.ownerTokens?.get(ownerLogin);
        }
        return this.sessions?.findAccessTokenForLogin(ownerLogin) ?? this.ownerTokens?.get(ownerLogin);
    }

    protected fetchRepositoryMeta(token: string, owner: string, repo: string): Promise<{ defaultBranch?: string }> {
        return fetchGithubRepository(token, owner, repo);
    }

    protected createPullRequest(
        token: string,
        input: { owner: string; repo: string; title: string; head: string; base: string; body: string; draft: boolean },
    ): ReturnType<typeof createGithubPullRequest> {
        return createGithubPullRequest(token, input);
    }

    /** Number of the OPEN pull request whose head is `branch`, if any; closed and merged ones do not count. */
    protected async findOpenPullRequestNumber(token: string, owner: string, repo: string, branch: string): Promise<number | undefined> {
        return pickGithubOpenPullRequestNumber(await this.fetchPullRequestsForHead(token, owner, repo, branch));
    }

    protected fetchPullRequestsForHead(token: string, owner: string, repo: string, branch: string): Promise<GithubPullRequestHeadCandidate[]> {
        return fetchGithubPullRequestsForHead(token, owner, repo, branch, 'open');
    }

    /** Subject and body of the HEAD commit (the user route's pull request title and default body). */
    protected async readLastCommitMessage(cwd: string): Promise<{ readonly subject: string; readonly body: string }> {
        const message = await this.runReadOnlyGit(cwd, ['log', '-1', '--format=%B']).catch(() => '');
        const [subject = '', ...rest] = message.replace(/\r\n/g, '\n').split('\n');
        return { subject: subject.trim(), body: rest.join('\n').trim() };
    }

    protected isDirectory(target: string): boolean {
        try {
            return fs.statSync(target).isDirectory();
        } catch {
            return false;
        }
    }

    protected runReadOnlyGit(cwd: string, args: string[]): Promise<string> {
        return new Promise((resolve, reject) => {
            execFile('git', ['-C', cwd, ...args], {
                timeout: LOCAL_GIT_TIMEOUT_MS,
                maxBuffer: 1024 * 1024,
                env: {
                    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
                    GIT_TERMINAL_PROMPT: '0',
                },
            }, (error, stdout, stderr) => {
                if (error) {
                    reject(new Error((stderr || error.message).trim()));
                    return;
                }
                resolve(stdout);
            });
        });
    }

    protected mapGithubError(ownerLogin: string, error: unknown, fallback: string): QaapAgentGitError {
        const status = (error as { status?: number })?.status;
        const message = error instanceof Error ? error.message : fallback;
        if (status === 401 || /authentication failed|bad credentials|401/i.test(message)) {
            this.ownerTokens?.forget(ownerLogin);
            return new QaapAgentGitError(401, 'GitHub session expired or rejected. Sign in with GitHub in Qaap and retry.', 'github-session-expired');
        }
        if (status === 422 || status === 403 || status === 404) {
            return new QaapAgentGitError(status, message, 'github-refused', undefined, message);
        }
        return new QaapAgentGitError(502, message || fallback, 'github-failed', undefined, message || fallback);
    }

    protected sendError(res: Response, error: unknown): void {
        if (res.headersSent) {
            return;
        }
        if (error instanceof QaapAgentGitError) {
            res.status(error.status).json({ error: error.message });
            return;
        }
        const message = error instanceof Error ? error.message : 'Agent git operation failed.';
        res.status(500).json({ error: message });
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
