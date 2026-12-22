// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { Request, Response } from '@theia/core/shared/express';
import {
    QAAP_AUTH_SESSION_COOKIE,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    isPathUnderUserWorkspace,
    isUserWorkspaceContainerPath,
    normalizeIsolationPath,
    QAAP_SKIP_AUTH_USER_LOGIN,
    QAAP_USER_REPOS_SEGMENT,
    resolveQaapReposRoot,
    resolveQaapTaskWorktreeRoots,
    resolveRepositoryWorkspacePath,
    resolveUserReposRoot,
    safeUserIdSegment,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import { QAAP_AGENT_TASK_API_PATH } from '../common/qaap-agent-task-client';
import { QaapApiTokenStore } from './qaap-api-token-store';
import { QaapHandoffLinkStore, type QaapHandoffLinkRecord } from './qaap-handoff-link-store';
import { QAAP_HANDOFF_LINK_PATH, QAAP_HANDOFF_WHOAMI_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QAAP_HANDOFF_TRANSFER_ROUTES } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapGithubSessionIdentityBackfill } from './qaap-github-session-identity-backfill';
import { QaapGithubSessionStore, type QaapGithubStoredSession } from './qaap-github-session-store';
import { QaapGithubOwnerTokenCache } from './qaap-github-owner-token-cache';
import { isRealPathUnder } from './qaap-realpath-guard';
import {
    QAAP_TENANT_BACKEND_ASSERTION_HEADER,
    QAAP_TENANT_BACKEND_MODE_ENV,
    QAAP_TENANT_BACKEND_SECRET_ENV,
    QAAP_TENANT_LOGIN_ENV,
    verifyQaapTenantBackendAssertion,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';

/**
 * Outcome of normalizing a client-supplied agent `cwd` to the authenticated user's per-user
 * repository tree. `ok` carries the canonical `/workspace/repos/users/{login}/{owner}/{repo}` path
 * to actually run in; `needs-project` means the path is a workspace container (no single repo) and
 * the client must pick a project (HTTP 400); `denied` means the path could not be resolved to an
 * owned repository (HTTP 403).
 */
export type QaapResolvedRepositoryCwd =
    | { readonly kind: 'ok'; readonly cwd: string }
    | { readonly kind: 'needs-project' }
    | { readonly kind: 'denied' };

export type QaapGithubAuthContext =
    | {
        readonly kind: 'authenticated';
        readonly session: QaapGithubStoredSession;
        readonly sessionId: string;
        readonly userLogin: string;
        /** Set when a personal API token (not the browser session) authenticated the request. */
        readonly apiTokenId?: string;
    }
    | { readonly kind: 'skip'; readonly userLogin: string }
    | { readonly kind: 'unauthorized' };

export type QaapSecurityEventAction =
    | 'list_repositories'
    | 'open_repository'
    | 'clone_repository'
    | 'create_repository'
    | 'delete_repository'
    | 'merge_pull_request'
    | 'list_pull_requests'
    | 'project_session'
    | 'git_review'
    | 'agent_conversation'
    | 'agent_task'
    | 'workspace_path';

/** Raw Node requests (WebSocket upgrade, preview ports) carry `url`; Express ones also `originalUrl`. */
export type QaapAuthRequest = Pick<Request, 'headers'> & { readonly method?: string; readonly url?: string; readonly originalUrl?: string };

const AGENT_TASK_ID_SEGMENT = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** The only routes a personal API token can call (see `isApiTokenScope`). Task ids are UUIDs. */
export const QAAP_API_TOKEN_ROUTES: ReadonlyArray<{ readonly method: string; readonly path: RegExp }> = [
    { method: 'POST', path: new RegExp(`^${QAAP_AGENT_TASK_API_PATH}$`) },
    { method: 'GET', path: new RegExp(`^${QAAP_AGENT_TASK_API_PATH}$`) },
    { method: 'GET', path: new RegExp(`^${QAAP_AGENT_TASK_API_PATH}/${AGENT_TASK_ID_SEGMENT}$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_AGENT_TASK_API_PATH}/${AGENT_TASK_ID_SEGMENT}/cancel$`) },
];

/**
 * The only routes a desktop link token (`qaap_lnk_`, `doc/qaap-cloud-handoff.md`) can call, all under
 * `/qaap/api/handoff/`. Kept apart from {@link QAAP_API_TOKEN_ROUTES}: a link token never authenticates through
 * {@link QaapGithubAuthGuard.authenticate}, so the rest of the API never sees it as a caller.
 */
export const QAAP_HANDOFF_LINK_TOKEN_ROUTES: ReadonlyArray<{ readonly method: string; readonly path: RegExp }> = [
    { method: 'GET', path: new RegExp(`^${QAAP_HANDOFF_WHOAMI_PATH}$`) },
    { method: 'DELETE', path: new RegExp(`^${QAAP_HANDOFF_LINK_PATH}$`) },
    // Moving conversations (import, export, lease, heartbeat), the automatic handoff (mirror, activate), and remote control's live view and results: exactly the transfer routes.
    ...QAAP_HANDOFF_TRANSFER_ROUTES,
];

/** Shared GitHub session resolution and multi-tenant ownership checks for Qaap HTTP endpoints. */
@injectable()
export class QaapGithubAuthGuard {
    @inject(QaapGithubSessionStore)
    protected readonly sessions: QaapGithubSessionStore;

    @inject(QaapApiTokenStore) @optional()
    protected readonly apiTokens: QaapApiTokenStore | undefined;

    @inject(QaapHandoffLinkStore) @optional()
    protected readonly handoffLinks: QaapHandoffLinkStore | undefined;

    /** Keeps the owner's token from verified tenant assertions for request-less work (task pull requests). */
    @inject(QaapGithubOwnerTokenCache) @optional()
    protected readonly ownerTokens: QaapGithubOwnerTokenCache | undefined;

    /** Fills in the GitHub account id of sessions created before it was stored (control plane only). */
    @inject(QaapGithubSessionIdentityBackfill) @optional()
    protected readonly identityBackfill: QaapGithubSessionIdentityBackfill | undefined;

    protected readonly reposRoot = resolveQaapReposRoot();

    // Only `req.headers` is ever read on this path (see `authenticateTenantBackend` and
    // `resolveGithubSession` → `resolveSessionId` → `readSessionIdFromCookie`), so a plain
    // `http.IncomingMessage` (no Express-specific members) is accepted here too — the dev-preview
    // WebSocket-upgrade and legacy-port paths authenticate raw Node requests, not Express ones.
    authenticate(req: QaapAuthRequest): QaapGithubAuthContext {
        if (this.isTenantBackendMode()) {
            // Only the control-plane proxy's assertion counts here. The tenant-local stores are
            // writable from inside the tenant, so a cookie or API token resolved against them is not.
            return this.authenticateTenantBackend(req) ?? { kind: 'unauthorized' };
        }
        const session = this.resolveGithubSession(req);
        if (session) {
            this.identityBackfill?.schedule(session.sessionId, session.stored);
            return {
                kind: 'authenticated',
                session: session.stored,
                sessionId: session.sessionId,
                userLogin: session.stored.user.login,
            };
        }
        const tokenSession = this.resolveApiTokenSession(req);
        if (tokenSession) {
            this.logApiTokenUse(req, tokenSession.stored.user.login, tokenSession.tokenId);
            this.identityBackfill?.schedule(tokenSession.sessionId, tokenSession.stored);
            return {
                kind: 'authenticated',
                session: tokenSession.stored,
                sessionId: tokenSession.sessionId,
                userLogin: tokenSession.stored.user.login,
                apiTokenId: tokenSession.tokenId,
            };
        }
        if (this.isSkipAuthEnabled()) {
            return { kind: 'skip', userLogin: QAAP_SKIP_AUTH_USER_LOGIN };
        }
        return { kind: 'unauthorized' };
    }

    /**
     * A tenant backend is reachable only through the control-plane proxy. It does not receive the
     * shared session store or the browser's authority to choose an owner; the proxy supplies a
     * short-lived HMAC assertion whose tenant is fixed by the container environment.
     */
    protected authenticateTenantBackend(req: Pick<Request, 'headers'>): Extract<QaapGithubAuthContext, { kind: 'authenticated' }> | undefined {
        if (!this.isTenantBackendMode()) {
            return undefined;
        }
        const rawHeader = req.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER];
        const token = typeof rawHeader === 'string' ? rawHeader : undefined;
        const payload = verifyQaapTenantBackendAssertion(
            token,
            process.env[QAAP_TENANT_BACKEND_SECRET_ENV],
            process.env[QAAP_TENANT_LOGIN_ENV],
        );
        if (!payload) {
            return undefined;
        }
        this.ownerTokens?.remember(payload.tenantLogin, payload.githubAccessToken);
        return {
            kind: 'authenticated',
            sessionId: `tenant-backend:${payload.tenantLogin.toLowerCase()}`,
            userLogin: payload.tenantLogin,
            session: {
                accessToken: payload.githubAccessToken,
                user: payload.user,
            },
        };
    }

    /**
     * The signed purpose of the control plane's tenant assertion on this request (tenant backend only), e.g. `'handoff'`
     * for a desktop transfer the control plane authenticated with a link token. `undefined` for a plain browser proxy hop.
     */
    tenantAssertionPurpose(req: Pick<Request, 'headers'>): 'handoff' | undefined {
        if (!this.isTenantBackendMode()) {
            return undefined;
        }
        const rawHeader = req.headers[QAAP_TENANT_BACKEND_ASSERTION_HEADER];
        const payload = verifyQaapTenantBackendAssertion(
            typeof rawHeader === 'string' ? rawHeader : undefined,
            process.env[QAAP_TENANT_BACKEND_SECRET_ENV],
            process.env[QAAP_TENANT_LOGIN_ENV],
        );
        return payload?.purpose;
    }

    protected isTenantBackendMode(): boolean {
        return /^(1|true)$/i.test(process.env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '');
    }

    resolveUserLogin(ctx: QaapGithubAuthContext): string | undefined {
        if (ctx.kind === 'authenticated' || ctx.kind === 'skip') {
            return ctx.userLogin;
        }
        return undefined;
    }

    userWorkspaceRoot(ctx: QaapGithubAuthContext): string | undefined {
        const login = this.resolveUserLogin(ctx);
        return login ? resolveUserReposRoot(this.reposRoot, login) : undefined;
    }

    /** The caller's canonical clone of `owner/repo` ({@link resolveRepositoryWorkspacePath}), or `undefined` without a login. */
    repositoryWorkspacePath(ctx: QaapGithubAuthContext, owner: string, repo: string): string | undefined {
        const login = this.resolveUserLogin(ctx);
        return login ? resolveRepositoryWorkspacePath(this.reposRoot, login, owner, repo) : undefined;
    }

    ownsWorkspacePath(ctx: QaapGithubAuthContext, targetPath: string): boolean {
        if (ctx.kind === 'skip') {
            return true;
        }
        if (ctx.kind === 'unauthorized') {
            return false;
        }
        if (this.pathBelongsToUser(ctx.userLogin, targetPath) || this.pathIsUserWorktree(ctx.userLogin, targetPath)) {
            return true;
        }
        // A legacy/flat (`.../repos/{owner}/{repo}`) or bare-name cwd that maps to an existing clone
        // inside the caller's own per-user tree is still theirs — accept it so pre-migration
        // conversations/tasks remain visible and resumable.
        return this.resolveOwnedRepositoryCwdForLogin(ctx.userLogin, targetPath).kind === 'ok';
    }

    /**
     * Strict, symlink-safe ownership: `targetPath` really lies in the caller's own repositories tree or
     * in one of the caller's worktrees. Unlike {@link ownsWorkspacePath} it never maps a legacy or bare
     * cwd onto the caller's clone, so `true` means the bytes at `targetPath` are the caller's own.
     */
    ownsWorkspacePathStrictly(ctx: QaapGithubAuthContext, targetPath: string): boolean {
        if (ctx.kind === 'skip') {
            return true;
        }
        if (ctx.kind === 'unauthorized') {
            return false;
        }
        return this.pathBelongsToUser(ctx.userLogin, targetPath) || this.pathIsUserWorktree(ctx.userLogin, targetPath);
    }

    /**
     * Normalize a client-supplied agent `cwd` to the authenticated user's canonical per-user
     * repository path, so agent turns run under `/workspace/repos/users/{login}/{owner}/{repo}` even
     * when the client sends the container root (`/workspace`), a bare repo name (`laaaaa`), a legacy
     * flat path (`/workspace/repos/{owner}/{repo}`), or a `github:owner/repo` key.
     *
     * SECURITY: the destination is ALWAYS rebuilt from the authenticated `login` — a caller can only
     * ever influence the `{owner}/{repo}` tail, never the tenant segment. A path pointing at another
     * user's tree rebuilds under the caller's own root and is rejected when that clone does not exist.
     * The candidate must exist on disk as a directory and pass the symlink-safe ownership check.
     */
    resolveOwnedRepositoryCwd(ctx: QaapGithubAuthContext, rawCwd: string | undefined): QaapResolvedRepositoryCwd {
        if (ctx.kind === 'skip') {
            const trimmed = rawCwd?.trim();
            if (!trimmed) {
                return { kind: 'denied' };
            }
            // Skip-auth (local dev) leaves paths unmanaged, but a managed container must still be
            // refused: an agent turn there would ingest every repository at once.
            return isQaapWorkspaceContainerPath(trimmed) ? { kind: 'needs-project' } : { kind: 'ok', cwd: trimmed };
        }
        if (ctx.kind === 'unauthorized') {
            return { kind: 'denied' };
        }
        return this.resolveOwnedRepositoryCwdForLogin(ctx.userLogin, rawCwd);
    }

    /** Login-scoped core of {@link resolveOwnedRepositoryCwd}, usable by token-authenticated callers. */
    resolveOwnedRepositoryCwdForLogin(userLogin: string | undefined, rawCwd: string | undefined): QaapResolvedRepositoryCwd {
        const login = userLogin?.trim();
        const trimmed = rawCwd?.trim();
        if (!login || !trimmed) {
            return { kind: 'denied' };
        }
        // 1. Already a concrete owned repository path (not a container level) — keep as-is.
        if (isPathUnderUserWorkspace(trimmed, this.reposRoot, login)
            && !isUserWorkspaceContainerPath(trimmed, this.reposRoot, login)) {
            // The lexical checks above normalize separators (a Windows browser sends
            // `\workspace\repos\users\...` from FileUri.fsPath); stat/return the same normalized
            // path so the task does not keep, or fail on, the backslash form on a Linux host.
            return this.acceptOwnedRepositoryCwd(login, normalizeIsolationPath(trimmed));
        }
        // 2. Derive {owner, repo} from a `github:` key or a legacy/new repository path.
        const derived = this.deriveOwnerRepoFromCwd(trimmed);
        if (derived && !(this.isRepositorySegment(derived.owner) && this.isRepositorySegment(derived.repo))) {
            // `github:octo/..` would rebuild to the caller's user root (every repository at once).
            return { kind: 'denied' };
        }
        if (derived) {
            const candidate = resolveRepositoryWorkspacePath(this.reposRoot, login, derived.owner, derived.repo);
            return this.acceptOwnedRepositoryCwd(login, candidate);
        }
        // 3. Bare repo name (no separators) — accept only a unique match under the caller's own root.
        if (!trimmed.includes('/') && !trimmed.includes('\\')) {
            const match = this.findUniqueOwnedRepoByName(resolveUserReposRoot(this.reposRoot, login), trimmed);
            if (match === 'ambiguous') {
                return { kind: 'needs-project' };
            }
            return match ? this.acceptOwnedRepositoryCwd(login, match) : { kind: 'denied' };
        }
        // 4. A workspace container (`/workspace`, repos root, user root, owner dir) — no single repo.
        return { kind: 'needs-project' };
    }

    /**
     * The caller's own canonical clone that `rawCwd` names but that is absent from disk, so it may be
     * cloned again before an agent runs there. Only a `github:owner/repo` key or a path lexically inside
     * the caller's own tree qualifies — another user's path never does. `undefined` when anything already
     * sits at the clone path, or when an existing directory on the way is a symlink: a clone through it
     * could land outside the caller's tree.
     */
    missingOwnedRepositoryClone(userLogin: string | undefined, rawCwd: string | undefined): { owner: string; repo: string; path: string } | undefined {
        const login = userLogin?.trim();
        const trimmed = rawCwd?.trim();
        if (!login || !trimmed) {
            return undefined;
        }
        const userRoot = resolveUserReposRoot(this.reposRoot, login);
        let derived: { owner: string; repo: string } | undefined;
        if (/^github:/.test(trimmed)) {
            derived = this.deriveOwnerRepoFromCwd(trimmed);
        } else if (isPathUnderUserWorkspace(trimmed, this.reposRoot, login)) {
            const [owner, repo] = path.relative(userRoot, normalizeIsolationPath(trimmed)).split(/[\\/]/);
            derived = owner && repo ? { owner, repo } : undefined;
        }
        if (!derived || !this.isRepositorySegment(derived.owner) || !this.isRepositorySegment(derived.repo)) {
            return undefined;
        }
        const clonePath = resolveRepositoryWorkspacePath(this.reposRoot, login, derived.owner, derived.repo);
        if (!isPathUnderUserWorkspace(clonePath, this.reposRoot, login) || isUserWorkspaceContainerPath(clonePath, this.reposRoot, login)) {
            return undefined;
        }
        // The owner directory is the only level between the user root and the clone.
        if (!this.isMissingOrRealDirectory(path.dirname(clonePath))) {
            this.logSecurityEvent('symlink_escape_denied', { userLogin: login, targetPath: clonePath });
            return undefined;
        }
        try {
            fs.lstatSync(clonePath);
            return undefined;
        } catch {
            return { ...derived, path: clonePath };
        }
    }

    protected isMissingOrRealDirectory(dir: string): boolean {
        try {
            const stat = fs.lstatSync(dir);
            return stat.isDirectory() && !stat.isSymbolicLink();
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ENOENT';
        }
    }

    /** A GitHub owner/repository name segment; `.`/`..` would climb out of the clone path. */
    protected isRepositorySegment(value: string): boolean {
        return /^[A-Za-z0-9_.-]+$/.test(value) && !/^\.+$/.test(value);
    }

    /** Extract `{owner, repo}` from a cwd, PRESERVING case (disk lookups are case-sensitive on Linux). */
    protected deriveOwnerRepoFromCwd(rawCwd: string): { owner: string; repo: string } | undefined {
        const schemeMatch = /^github:([^/]+)\/(.+)$/.exec(rawCwd);
        if (schemeMatch) {
            return { owner: schemeMatch[1], repo: schemeMatch[2] };
        }
        const segments = rawCwd.replace(/\\/g, '/').split('/').filter(Boolean);
        const reposIndex = segments.lastIndexOf('repos');
        if (reposIndex < 0) {
            return undefined;
        }
        const after = segments.slice(reposIndex + 1);
        if (after[0] === QAAP_USER_REPOS_SEGMENT) {
            return after.length >= 4 ? { owner: after[2], repo: after[3] } : undefined;
        }
        return after.length >= 2 ? { owner: after[0], repo: after[1] } : undefined;
    }

    /** Find a single `{userRoot}/{owner}/{repoName}` directory; `'ambiguous'` when more than one owner has it. */
    protected findUniqueOwnedRepoByName(userRoot: string, repoName: string): string | 'ambiguous' | undefined {
        let ownerDirs: string[];
        try {
            ownerDirs = fs.readdirSync(userRoot, { withFileTypes: true })
                .filter(entry => entry.isDirectory())
                .map(entry => entry.name);
        } catch {
            return undefined;
        }
        const matches: string[] = [];
        for (const owner of ownerDirs) {
            const candidate = path.join(userRoot, owner, repoName);
            try {
                if (fs.statSync(candidate).isDirectory()) {
                    matches.push(candidate);
                }
            } catch {
                /* not a directory */
            }
        }
        if (matches.length > 1) {
            return 'ambiguous';
        }
        return matches[0];
    }

    /** Accept a candidate only when it exists on disk and passes the lexical + realpath ownership check. */
    protected acceptOwnedRepositoryCwd(userLogin: string, candidate: string): QaapResolvedRepositoryCwd {
        let isDirectory = false;
        try {
            isDirectory = fs.statSync(candidate).isDirectory();
        } catch {
            isDirectory = false;
        }
        if (!isDirectory) {
            return { kind: 'denied' };
        }
        if (!this.pathBelongsToUser(userLogin, candidate)) {
            return { kind: 'denied' };
        }
        return { kind: 'ok', cwd: path.resolve(candidate) };
    }

    /**
     * Ownership check combining the fast lexical prefix test with a symlink-safe realpath test.
     * The lexical check alone can be defeated by a symlink planted inside the user's own workspace
     * (e.g. `.../alice/link -> .../bob/secret`): the string still starts with alice's root, but the
     * real target is bob's tree. Requiring BOTH closes that cross-tenant escape.
     */
    /**
     * "New Worktree" conversations (and legacy parallel-root ones) live outside the repos tree, under the caller's own
     * tenant segment of the worktrees / parallel roots (`/tmp/qaap-worktrees/<login>/<id>`). Without this
     * their conversations and tasks were treated as foreign: hidden from the owner's list and answered
     * with "Conversation not found". Symlink-safe like {@link pathBelongsToUser}.
     */
    protected pathIsUserWorktree(userLogin: string, targetPath: string): boolean {
        const tenant = safeUserIdSegment(userLogin);
        return resolveQaapTaskWorktreeRoots()
            .map(root => path.join(root, tenant))
            .some(root => isRealPathUnder(targetPath, root));
    }

    protected pathBelongsToUser(userLogin: string, targetPath: string): boolean {
        if (!isPathUnderUserWorkspace(targetPath, this.reposRoot, userLogin)) {
            return false;
        }
        const userRoot = resolveUserReposRoot(this.reposRoot, userLogin);
        if (!isRealPathUnder(targetPath, userRoot)) {
            this.logSecurityEvent('symlink_escape_denied', { userLogin, targetPath });
            return false;
        }
        return true;
    }

    /**
     * Ownership check for a known login without an HTTP session context — used by trusted
     * server-to-server callers (e.g. the agent helper CLI authenticated by a per-user token).
     * An undefined/empty login (shared/anonymous bucket) is treated as unscoped and allowed.
     */
    loginOwnsWorkspacePath(userLogin: string | undefined, targetPath: string): boolean {
        if (!userLogin?.trim()) {
            return true;
        }
        return this.pathBelongsToUser(userLogin, targetPath);
    }

    /** Returns false and sends 403 when the path is outside the user's workspace tree. */
    assertWorkspacePathOwned(req: Request, res: Response, targetPath: string, action: QaapSecurityEventAction): boolean {
        const ctx = this.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return false;
        }
        if (ctx.kind === 'skip') {
            return true;
        }
        // The caller's own "New Worktree" checkouts count as theirs, as in ownsWorkspacePath: without it a worktree
        // conversation could not reserve a preview port ("Qaap could not reserve an isolated preview port"), upload a
        // file or open its review (three ownership_denied on staging, 24 Nov 2026). Symlink-safe like the repos check.
        if (!this.pathBelongsToUser(ctx.userLogin, targetPath) && !this.pathIsUserWorktree(ctx.userLogin, targetPath)) {
            this.logSecurityEvent('ownership_denied', {
                action,
                userLogin: ctx.userLogin,
                targetPath,
            });
            res.status(403).json({ error: 'Forbidden' });
            return false;
        }
        return true;
    }

    /** Returns false and sends 403 without leaking resource details. */
    denyForbidden(res: Response, req: Request, action: QaapSecurityEventAction, detail?: Record<string, unknown>): false {
        const ctx = this.authenticate(req);
        this.logSecurityEvent('ownership_denied', {
            action,
            userLogin: ctx.kind === 'authenticated' ? ctx.userLogin : undefined,
            ...detail,
        });
        res.status(403).json({ error: 'Forbidden' });
        return false;
    }

    logSecurityEvent(event: string, detail: Record<string, unknown>): void {
        console.warn('[qaap-security]', JSON.stringify({
            event,
            at: new Date().toISOString(),
            ...detail,
        }));
    }

    protected skipAuthInProductionWarned = false;

    /**
     * Skip-auth (no login, everyone becomes the shared `_dev` bucket) is a LOCAL-DEV-ONLY switch.
     * There is deliberately no production override: an environment variable must never be able to
     * turn a hosted multi-tenant deployment into an unauthenticated shared bucket.
     */
    isSkipAuthEnabled(): boolean {
        const requested = process.env.QAAP_SKIP_AUTH === 'true' || process.env.QAAP_SKIP_AUTH === '1';
        if (!requested) {
            return false;
        }
        if (this.isProductionRuntime()) {
            if (!this.skipAuthInProductionWarned) {
                this.skipAuthInProductionWarned = true;
                console.error('[qaap-security] REFUSING QAAP_SKIP_AUTH in a production runtime — authentication stays ON. '
                    + 'Skip-auth is local-dev only and has no production override.');
            }
            return false;
        }
        return true;
    }

    /** True when this looks like a hosted/production deployment rather than local dev. */
    protected isProductionRuntime(): boolean {
        const cloudMode = process.env.QAAP_CLOUD_MODE?.trim().toLowerCase();
        return process.env.NODE_ENV === 'production' || (!!cloudMode && cloudMode !== 'local');
    }

    /**
     * `Authorization: Bearer qaap_pat_…` from a headless caller. The token acts for the GitHub
     * session it was created from, so signing out of that session revokes it as well.
     */
    resolveApiTokenSession(req: QaapAuthRequest): { stored: QaapGithubStoredSession; sessionId: string; tokenId: string } | undefined {
        if (this.isTenantBackendMode()) {
            return undefined;
        }
        const token = this.readBearerApiToken(req);
        const record = token && this.isApiTokenScope(req) ? this.apiTokens?.resolve(token) : undefined;
        const stored = record ? this.sessions.getSession(record.sessionId) : undefined;
        if (!record || !stored || stored.user.login.toLowerCase() !== record.ownerLogin.toLowerCase()) {
            return undefined;
        }
        return { stored, sessionId: record.sessionId, tokenId: record.id };
    }

    /** Requests already audited, so a handler that authenticates twice logs one `api_token_use`. */
    protected readonly auditedApiTokenRequests = new WeakSet<object>();

    /** Audit trail for a leaked token: which token id acted, as whom, on which route. Never the secret. */
    protected logApiTokenUse(req: QaapAuthRequest, userLogin: string, tokenId: string): void {
        if (this.auditedApiTokenRequests.has(req)) {
            return;
        }
        this.auditedApiTokenRequests.add(req);
        this.logSecurityEvent('api_token_use', {
            userLogin,
            tokenId,
            method: req.method,
            path: (req.originalUrl ?? req.url ?? '').split('?')[0],
        });
    }

    /**
     * A personal API token is for headless agent tasks only: plain HTTP requests matching
     * {@link QAAP_API_TOKEN_ROUTES} (create, list, read and cancel a task). Everything else, including
     * the rest of the agent-task API (CLI updates, warm-up, project deletion, retry/resume, the event
     * stream) and IDE RPC/terminal WebSockets, files, GitHub repository/PR actions, settings with
     * provider keys and billing, still needs the browser session.
     */
    protected isApiTokenScope(req: QaapAuthRequest): boolean {
        if (req.headers.upgrade) {
            return false;
        }
        const method = req.method?.toUpperCase();
        const pathname = (req.originalUrl ?? req.url ?? '').split('?')[0];
        return QAAP_API_TOKEN_ROUTES.some(route => route.method === method && route.path.test(pathname));
    }

    /**
     * `Authorization: Bearer qaap_lnk_…` from a linked desktop, honoured only on {@link QAAP_HANDOFF_LINK_TOKEN_ROUTES}
     * (plain HTTP, never a WebSocket upgrade) and never in a tenant backend, whose stores the tenant can write.
     */
    resolveHandoffLinkToken(req: QaapAuthRequest): QaapHandoffLinkRecord | undefined {
        if (this.isTenantBackendMode() || req.headers.upgrade) {
            return undefined;
        }
        const header = req.headers.authorization;
        const match = typeof header === 'string' ? /^Bearer\s+(qaap_lnk_\S+)$/i.exec(header.trim()) : undefined;
        const method = req.method?.toUpperCase();
        // Lower-cased like `isControlPlanePath`: Express matches routes case-insensitively.
        const pathname = (req.originalUrl ?? req.url ?? '').split('?')[0].toLowerCase();
        if (!match || !QAAP_HANDOFF_LINK_TOKEN_ROUTES.some(route => route.method === method && route.path.test(pathname))) {
            return undefined;
        }
        return this.handoffLinks?.resolveToken(match[1]);
    }

    /** True when the request carries any bearer token (personal API or desktop link): those never manage tokens. */
    hasAnyBearerToken(req: Pick<Request, 'headers'>): boolean {
        const header = req.headers.authorization;
        return typeof header === 'string' && /^Bearer\s+\S+/i.test(header.trim());
    }

    /** True when the request carries a personal API token (token routes refuse to mint more). */
    hasBearerApiToken(req: Pick<Request, 'headers'>): boolean {
        return !!this.readBearerApiToken(req);
    }

    protected readBearerApiToken(req: Pick<Request, 'headers'>): string | undefined {
        const header = req.headers.authorization;
        const match = typeof header === 'string' ? /^Bearer\s+(qaap_pat_\S+)$/i.exec(header.trim()) : undefined;
        return match?.[1];
    }

    /** Returns a persisted GitHub OAuth session, ignoring stale cookie/header ids. */
    resolveGithubSession(req: Pick<Request, 'headers'>): { stored: QaapGithubStoredSession; sessionId: string } | undefined {
        if (this.isTenantBackendMode()) {
            return undefined;
        }
        const sessionId = this.resolveSessionId(req);
        if (!sessionId) {
            return undefined;
        }
        const stored = this.sessions.getSession(sessionId);
        return stored ? { stored, sessionId } : undefined;
    }

    resolveSessionId(req: Pick<Request, 'headers'>): string | undefined {
        // Cookie-only: the legacy x-qaap-session-id header fallback was removed (July 2026)
        // so a session id exfiltrated from an old localStorage copy is no longer usable.
        const cookieId = this.readSessionIdFromCookie(req);
        if (cookieId && this.sessions.getSession(cookieId)) {
            return cookieId;
        }
        return undefined;
    }

    protected readSessionIdFromCookie(req: Pick<Request, 'headers'>): string | undefined {
        const cookieHeader = req.headers.cookie;
        if (!cookieHeader || typeof cookieHeader !== 'string') {
            return undefined;
        }
        for (const part of cookieHeader.split(';')) {
            const trimmed = part.trim();
            const eq = trimmed.indexOf('=');
            if (eq <= 0) {
                continue;
            }
            const name = trimmed.slice(0, eq);
            if (name === QAAP_AUTH_SESSION_COOKIE) {
                const value = trimmed.slice(eq + 1);
                if (value) {
                    return decodeURIComponent(value);
                }
            }
        }
        return undefined;
    }

}
