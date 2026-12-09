// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { isQaapHostedEnvironment } from './qaap-hosted-runtime';

/** Well-known segment under {@link resolveQaapReposRoot} for per-user clones. */
export const QAAP_USER_REPOS_SEGMENT = 'users';

/** Anonymous GitHub clones (unsigned / public-only) are isolated under this login bucket. */
export const QAAP_ANONYMOUS_USER_LOGIN = '_anonymous';

/** Dev skip-auth workspaces use this bucket so they never collide with real users. */
export const QAAP_SKIP_AUTH_USER_LOGIN = '_dev';

/**
 * Default on-disk root for cloned GitHub workspaces.
 * Production mounts `/workspace/repos`; local dev uses `~/.qaap/workspaces`.
 */
export function resolveQaapReposRoot(): string {
    if (process.env.QAAP_REPOS_ROOT?.trim()) {
        return process.env.QAAP_REPOS_ROOT.trim();
    }
    if (process.env.NODE_ENV === 'production') {
        return '/workspace/repos';
    }
    return path.join(os.homedir(), '.qaap', 'workspaces');
}

/**
 * Root under which per-conversation git worktrees live: `{root}/{segment}/{slug}`. The leaf is always
 * `qaap-worktrees` (project identity matches that segment).
 *
 * - `QAAP_WORKTREES_ROOT` wins when set.
 * - Linux servers (the VPS, tenant backends, staging) keep `{tmpdir}/qaap-worktrees`: their compose files mount a
 *   persistent volume at `/tmp/qaap-worktrees`.
 * - macOS, Windows and the desktop app use `~/.qaap/qaap-worktrees`. The OS temp dir is not a place for a task's
 *   work there: macOS deletes files older than 3 days from `$TMPDIR` (dirhelper, daily), and a backend started by
 *   another tool inherits that tool's per-run `TMPDIR`, so worktrees vanished with it.
 */
export function resolveQaapWorktreesRoot(runtime: QaapWorktreesRootRuntime = currentWorktreesRootRuntime()): string {
    const configured = runtime.env.QAAP_WORKTREES_ROOT?.trim();
    if (configured) {
        return configured;
    }
    if (runtime.platform === 'linux' && !runtime.electron) {
        return resolveQaapTmpWorktreesRoot();
    }
    return path.join(os.homedir(), '.qaap', 'qaap-worktrees');
}

/** What {@link resolveQaapWorktreesRoot} reads from the process (a parameter so specs can pick the platform). */
export interface QaapWorktreesRootRuntime {
    readonly platform: NodeJS.Platform;
    /** True in the desktop app's backend (Electron runtime), whatever the OS. */
    readonly electron: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
}

function currentWorktreesRootRuntime(): QaapWorktreesRootRuntime {
    return { platform: process.platform, electron: !!process.versions.electron, env: process.env };
}

/** Where every worktree lived before the root moved out of the temp dir on desktop: `{tmpdir}/qaap-worktrees`. */
export function resolveQaapTmpWorktreesRoot(): string {
    return path.join(os.tmpdir(), 'qaap-worktrees');
}

/**
 * Every `{root}/{tenant}/{slug}` conversation worktree root, for lifecycle scans (cleanup, GC, repository removal):
 * the current root and the temp-dir root of worktrees created before the move. Deduplicated: one root on Linux servers.
 */
export function resolveQaapConversationWorktreeRoots(): string[] {
    return [...new Set([resolveQaapWorktreesRoot(), resolveQaapTmpWorktreesRoot()])];
}

/**
 * Every root a task worktree may live under, for ownership and write-containment checks: the conversation roots
 * (worktrees created before the move stay owned and stay denied to other tasks) and the legacy Run-variants root.
 * Deduplicated, so a Linux server sees exactly the two roots it always had.
 */
export function resolveQaapTaskWorktreeRoots(): string[] {
    return [...new Set([...resolveQaapConversationWorktreeRoots(), resolveQaapParallelRoot()])];
}

/**
 * Root under which legacy (removed) Run-variants worktrees live, kept so they stay owned: `{tmpdir}/qaap-parallel/{segment}/{slug}/{variant}`.
 * The `{segment}` MUST be {@link safeUserIdSegment} of the login (like the repos + worktrees roots) so
 * the tenant-isolation model ({@link resolveTenantIsolationRoot}) and the uid registry recognize it.
 */
export function resolveQaapParallelRoot(): string {
    return path.join(os.tmpdir(), 'qaap-parallel');
}

/**
 * Root under which each tenant gets its own agent HOME in uid-per-user mode:
 * `{QAAP_TENANT_HOME_ROOT}/{segment}` (default `/home/qaap-tenants/{segment}`). A distinct,
 * tenant-owned (0700) HOME is required because the shared `QAAP_AGENT_HOME` (`/home/qaap-agent`)
 * is owned by the single fallback uid 1001 — under a per-tenant uid it is neither writable nor
 * private, so all tenants would otherwise share one home (leaking `~/.claude`, caches, tokens).
 */
export function resolveQaapTenantHomeRoot(): string {
    return process.env.QAAP_TENANT_HOME_ROOT?.trim() || '/home/qaap-tenants';
}

/** Root for persisted browser-visible data owned by one tenant. */
export function resolveQaapTenantConfigRoot(): string {
    return process.env.QAAP_TENANT_CONFIG_ROOT?.trim() || path.join(os.homedir(), '.qaap', 'users');
}

/** Tenant-owned data root shared by user storage, custom skills and future per-user state. */
export function resolveQaapTenantUserRoot(ownerLogin: string): string {
    const owner = ownerLogin.trim();
    if (!owner) {
        throw new Error('Cannot resolve a tenant data directory without an owner login.');
    }
    return path.join(resolveQaapTenantConfigRoot(), safeUserIdSegment(owner));
}

/** A single tenant's agent HOME: `{tenantHomeRoot}/{segment}`. `segment` is a {@link safeUserIdSegment}. */
export function resolveTenantHome(segment: string): string {
    return path.join(resolveQaapTenantHomeRoot(), segment);
}

/** Sanitize GitHub login / user id for use as a single path segment. */
export function safeUserIdSegment(login: string): string {
    const trimmed = login.trim();
    if (!trimmed) {
        return '_unknown';
    }
    const safe = trimmed.replace(/[^A-Za-z0-9_.-]/g, '_');
    return safe || '_unknown';
}

/**
 * Case-folded {@link safeUserIdSegment}: the tenant identity key. GitHub (and GitLab) logins are
 * case-insensitive, so `Alice` and `alice` are one account, and the Docker orchestrator names a
 * tenant's containers and mounts its trees inside a tenant backend under this key
 * (`/workspace/repos/users/{key}`). Compare tenant path segments with it, never with the raw login.
 */
export function tenantSegmentKey(loginOrSegment: string): string {
    return safeUserIdSegment(loginOrSegment).toLowerCase();
}

/**
 * Local skip-auth / anonymous buckets may still read the shared `~/.theia/settings.json`.
 * Authenticated GitHub/GitLab logins must never fall back to that file — it is one backend
 * process and would leak User A's API keys into User B's agent spawn.
 */
export function usesSharedAiSettingsFallback(ownerLogin: string | undefined): boolean {
    const login = ownerLogin?.trim();
    if (!login) {
        return true;
    }
    return login === QAAP_SKIP_AUTH_USER_LOGIN || login === QAAP_ANONYMOUS_USER_LOGIN;
}

/**
 * Whether this backend process may serve more than one person: a hosted runtime (where skip-auth is refused,
 * so callers are signed-in logins or the unauthenticated `_anonymous` bucket) that is not a dedicated
 * per-tenant backend (`QAAP_TENANT_BACKEND_MODE=1` serves exactly one login and receives no operator
 * provider credentials). Local / dev runs are single-user.
 */
export function isQaapMultiUserBackend(env: NodeJS.ProcessEnv = process.env): boolean {
    // Literal on purpose: `QAAP_TENANT_BACKEND_MODE_ENV` lives in a crypto-importing module this browser-shared file avoids.
    if (/^(1|true)$/i.test(env.QAAP_TENANT_BACKEND_MODE?.trim() ?? '')) {
        return false;
    }
    return isQaapHostedEnvironment(env);
}

/**
 * Whether the operator's provider credentials (backend env such as `OPENAI_API_KEY`) must be withheld from
 * work done for `ownerLogin`: always for signed-in tenants, and for every caller (no login, skip-auth,
 * anonymous) on a multi-user backend — mirroring the fail-closed generic keystore RPC. Single-user /
 * local runs keep them.
 */
export function mustWithholdOperatorProviderCredentials(
    ownerLogin: string | undefined,
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    return !usesSharedAiSettingsFallback(ownerLogin) || isQaapMultiUserBackend(env);
}

/** Per-user AI/BYOK settings: `{home}/.qaap/users/{login}/settings.json`. */
export function resolveUserSettingsFilePath(userLogin: string, homeDir: string = os.homedir()): string {
    return path.join(homeDir, '.qaap', 'users', safeUserIdSegment(userLogin), 'settings.json');
}

/** Per-user workspace root: `{reposRoot}/users/{login}/`. */
export function resolveUserReposRoot(reposRoot: string, userLogin: string): string {
    return path.join(reposRoot, QAAP_USER_REPOS_SEGMENT, safeUserIdSegment(userLogin));
}

/** Absolute path for a user's clone of `owner/repo`. */
export function resolveRepositoryWorkspacePath(
    reposRoot: string,
    userLogin: string,
    owner: string,
    repo: string,
): string {
    const ownerDir = safeUserIdSegment(owner);
    const repoDir = safeUserIdSegment(repo);
    return path.join(resolveUserReposRoot(reposRoot, userLogin), ownerDir, repoDir);
}

/**
 * Which path semantics to use when normalizing workspace/cwd strings.
 * Always the **backend/host** OS — never the browser navigator — so a Windows laptop
 * talking to a Linux VPS still produces `/workspace/...`, and a Windows Electron host
 * still produces `C:\...`.
 */
export type IsolationPathHost = 'win32' | 'posix';

/** Host for the current Node/browserify process (`darwin`/`linux` → posix). */
export function resolveIsolationPathHost(): IsolationPathHost {
    return process.platform === 'win32' ? 'win32' : 'posix';
}

/**
 * Minimal path helpers when webpack/browserify leaves `path.posix` / `path.win32` as null
 * (common in the browser bundle — calling `.resolve` then throws and empties Files/Terminal).
 */
function createIsolationPathApi(host: IsolationPathHost): path.PlatformPath {
    const sep = host === 'win32' ? '\\' : '/';
    const toForward = (value: string): string => value.replace(/\\/g, '/');
    const isAbsolute = (value: string): boolean => {
        const forward = toForward(value);
        if (host === 'win32') {
            return /^[A-Za-z]:\//.test(forward) || forward.startsWith('//') || forward.startsWith('/');
        }
        return forward.startsWith('/');
    };
    const collapse = (segments: string[], absolute: boolean): string[] => {
        const out: string[] = [];
        for (const segment of segments) {
            if (!segment || segment === '.') {
                continue;
            }
            if (segment === '..') {
                if (out.length > 0 && out[out.length - 1] !== '..') {
                    out.pop();
                } else if (!absolute) {
                    out.push('..');
                }
                continue;
            }
            out.push(segment);
        }
        return out;
    };
    const resolve = (...parts: string[]): string => {
        let resolved = '';
        for (const part of parts) {
            if (!part) {
                continue;
            }
            const forward = toForward(part);
            if (isAbsolute(forward)) {
                resolved = forward;
            } else {
                resolved = resolved ? `${resolved.replace(/\/+$/, '')}/${forward}` : forward;
            }
        }
        if (!resolved) {
            return host === 'win32' ? `.${sep}` : '.';
        }
        const drive = host === 'win32' ? resolved.match(/^([A-Za-z]:)(\/.*)?$/) : undefined;
        const unc = host === 'win32' && resolved.startsWith('//');
        const body = drive ? (drive[2] || '/') : resolved;
        const absolute = host === 'posix'
            ? body.startsWith('/')
            : !!(drive || unc || body.startsWith('/'));
        const segments = collapse(body.split('/'), absolute);
        if (host === 'win32') {
            if (drive) {
                return `${drive[1]}${sep}${segments.join(sep)}`;
            }
            if (unc) {
                return `${sep}${sep}${segments.join(sep)}`;
            }
            return segments.join(sep) || '.';
        }
        return absolute ? `/${segments.join('/')}` : (segments.join('/') || '.');
    };
    const join = (...parts: string[]): string => {
        const filtered = parts.filter(part => !!part);
        if (filtered.length === 0) {
            return '.';
        }
        return resolve(filtered.map(toForward).join('/'));
    };
    const relative = (from: string, to: string): string => {
        const fromResolved = toForward(resolve(from)).replace(/\/+$/, '') || '/';
        const toResolved = toForward(resolve(to)).replace(/\/+$/, '') || '/';
        if (host === 'win32') {
            const fromDrive = fromResolved.slice(0, 2).toLowerCase();
            const toDrive = toResolved.slice(0, 2).toLowerCase();
            if (/^[a-z]:$/i.test(fromDrive) && /^[a-z]:$/i.test(toDrive) && fromDrive !== toDrive) {
                return resolve(to);
            }
        }
        const fromParts = fromResolved.split('/').filter(Boolean);
        const toParts = toResolved.split('/').filter(Boolean);
        let common = 0;
        while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
            common += 1;
        }
        const ups = fromParts.length - common;
        const downs = toParts.slice(common);
        const rel = [...Array(ups).fill('..'), ...downs].join('/');
        return rel || '.';
    };
    return {
        resolve,
        join,
        relative,
        isAbsolute,
        normalize: (value: string) => resolve(value),
        sep,
        delimiter: host === 'win32' ? ';' : ':',
        basename: path.basename,
        dirname: path.dirname,
        extname: path.extname,
        parse: path.parse,
        format: path.format,
        toNamespacedPath: (value: string) => value,
        posix: path.posix ?? (undefined as unknown as path.PlatformPath),
        win32: path.win32 ?? (undefined as unknown as path.PlatformPath),
    } as path.PlatformPath;
}

function pathApiForHost(host: IsolationPathHost): path.PlatformPath {
    const preferred = host === 'win32' ? path.win32 : path.posix;
    // Browser webpack builds often set path.posix / path.win32 to null.
    if (preferred && typeof preferred.resolve === 'function') {
        return preferred;
    }
    if (typeof path.resolve === 'function'
        && ((host === 'win32' && process.platform === 'win32')
            || (host === 'posix' && process.platform !== 'win32'))) {
        return path;
    }
    return createIsolationPathApi(host);
}

/** True when `targetPath` is inside the authenticated user's workspace tree. */
export function isPathUnderUserWorkspace(
    targetPath: string,
    reposRoot: string,
    userLogin: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): boolean {
    const api = pathApiForHost(host);
    const resolved = normalizeIsolationPath(targetPath, host);
    const userRoot = normalizeIsolationPath(resolveUserReposRoot(reposRoot, userLogin), host);
    const relative = api.relative(userRoot, resolved);
    return relative === '' || (!relative.startsWith('..') && !api.isAbsolute(relative));
}

/**
 * Extract the per-user path segment ({@link safeUserIdSegment} of the login) from a workspace path of
 * the form `{reposRoot}/users/{segment}/...`, or `undefined` when the path is not under the per-user
 * tree. Used to derive which tenant a spawned process belongs to from its cwd, so it can run under
 * that tenant's uid (uid-per-user isolation).
 */
export function resolveTenantSegmentFromWorkspacePath(
    reposRoot: string,
    targetPath: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): string | undefined {
    const api = pathApiForHost(host);
    return firstPathSegmentUnder(api.resolve(reposRoot, QAAP_USER_REPOS_SEGMENT), targetPath, host);
}

/**
 * Canonical absolute filesystem path for tenant isolation and workspace-scoped spawns.
 *
 * Cross-OS contract:
 * - Linux / macOS host (`posix`): `/workspace\\repos\\...` and `"/\workspace\repos\..."`
 *   (Windows-browser `FileUri.fsPath` of a POSIX URI) become `/workspace/repos/...`.
 * - Windows host (`win32`): `C:\Users\...`, `C:/Users/...`, and `file:///C:/Users/...`
 *   become a resolved absolute Windows path; separators are unified safely.
 *
 * Pass {@link IsolationPathHost} explicitly from the browser using `OS.backend` so the
 * client never resolves with the laptop's OS when the workspace lives on another OS.
 */
export function normalizeIsolationPath(
    input: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): string {
    const api = pathApiForHost(host);
    const trimmed = input.trim();
    if (!trimmed) {
        return api.resolve('.');
    }
    let candidate = trimmed;
    if (/^file:/i.test(candidate)) {
        try {
            if (typeof URL !== 'undefined') {
                const parsed = new URL(candidate);
                if (parsed.protocol === 'file:') {
                    candidate = decodeURIComponent(parsed.pathname);
                }
            } else {
                const withoutScheme = candidate.replace(/^file:\/\//i, '');
                if (withoutScheme.startsWith('/')) {
                    candidate = decodeURIComponent(withoutScheme);
                } else {
                    const slash = withoutScheme.indexOf('/');
                    candidate = slash >= 0 ? decodeURIComponent(withoutScheme.slice(slash)) : withoutScheme;
                }
            }
        } catch {
            // keep candidate as trimmed input
        }
    }
    // Unify separators. Collapse runs so "/\workspace" → "//workspace" → "/workspace".
    // Preserve real Windows UNC only when the input already looked like \\server\share or //server/share —
    // never when it was the Windows-browser mangling of a POSIX absolute ("/\workspace\...").
    const preserveUnc = host === 'win32' && (
        candidate.startsWith('\\\\')
        || (candidate.startsWith('//') && !candidate.startsWith('///'))
    );
    let unified = candidate.replace(/\\/g, '/');
    if (preserveUnc && /^\/\/[^/]/.test(unified)) {
        unified = `//${unified.slice(2).replace(/\/+/g, '/')}`;
    } else {
        unified = unified.replace(/\/+/g, '/');
    }
    // file:///C:/Users/... → pathname `/C:/Users/...` → `C:/Users/...` for win32.resolve
    const drivePrefixed = unified.match(/^\/([A-Za-z]:)(\/.*)?$/);
    if (drivePrefixed) {
        unified = drivePrefixed[1] + (drivePrefixed[2] || '/');
    }
    return api.resolve(unified);
}

/** The first path segment of `targetPath` directly under `base`, or `undefined` when not under it. */
export function firstPathSegmentUnder(
    base: string,
    targetPath: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): string | undefined {
    const api = pathApiForHost(host);
    const relative = api.relative(normalizeIsolationPath(base, host), normalizeIsolationPath(targetPath, host));
    if (!relative || relative.startsWith('..') || api.isAbsolute(relative)) {
        return undefined;
    }
    const [segment] = relative.split(api.sep);
    return segment || undefined;
}

/**
 * The directory whose owner-only (0700) lock isolates the tenant that `cwd` belongs to, plus that
 * tenant's path segment — covering BOTH the per-user repos root (`{reposRoot}/users/{segment}`) and
 * the per-conversation worktree root (`{worktreesRoot}/{segment}`). `undefined` when `cwd` is under
 * neither. The `segment` is the {@link safeUserIdSegment} of the login, so it keys the uid registry.
 */
export function resolveTenantIsolationRoot(
    reposRoot: string,
    worktreesRoot: string,
    cwd: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): { readonly root: string; readonly segment: string } | undefined {
    const api = pathApiForHost(host);
    const usersRoot = api.resolve(reposRoot, QAAP_USER_REPOS_SEGMENT);
    const reposSegment = firstPathSegmentUnder(usersRoot, cwd, host);
    if (reposSegment) {
        return { root: api.join(usersRoot, reposSegment), segment: reposSegment };
    }
    const worktreeSegment = firstPathSegmentUnder(worktreesRoot, cwd, host);
    if (worktreeSegment) {
        return { root: api.join(api.resolve(worktreesRoot), worktreeSegment), segment: worktreeSegment };
    }
    // Parallel-run variant worktrees ({tmpdir}/qaap-parallel/{segment}/{slug}/{variant}) are tenant
    // trees too — recognize them so the fail-closed cwd guard and the uid drop apply there as well.
    const parallelRoot = resolveQaapParallelRoot();
    const parallelSegment = firstPathSegmentUnder(parallelRoot, cwd, host);
    if (parallelSegment) {
        return { root: api.join(parallelRoot, parallelSegment), segment: parallelSegment };
    }
    return undefined;
}

/**
 * True when `targetPath` is a CONTAINER level of the user's workspace tree
 * rather than a repository: the user root itself (depth 0) or an owner
 * directory (depth 1). Repositories live at `{userRoot}/{owner}/{repo}`
 * (depth 2). Agent conversations must never target a container — the agent
 * would ingest every repository at once, which is the wrong scope and a
 * massive LLM context.
 */
export function isUserWorkspaceContainerPath(
    targetPath: string,
    reposRoot: string,
    userLogin: string,
    host: IsolationPathHost = resolveIsolationPathHost(),
): boolean {
    if (!isPathUnderUserWorkspace(targetPath, reposRoot, userLogin, host)) {
        return false;
    }
    const api = pathApiForHost(host);
    const resolved = normalizeIsolationPath(targetPath, host);
    const userRoot = normalizeIsolationPath(resolveUserReposRoot(reposRoot, userLogin), host);
    const relative = api.relative(userRoot, resolved);
    const depth = relative === '' ? 0 : relative.split(api.sep).length;
    return depth < 2;
}

/**
 * A repository clone named by a workspace path. Case is preserved (clone folders keep GitHub's casing);
 * `login` is set for the per-user layout `repos/users/{login}/{owner}/{repo}`, unset for the legacy
 * flat `repos/{owner}/{repo}`.
 */
export interface QaapWorkspaceRepoClone {
    readonly owner: string;
    readonly repo: string;
    readonly login?: string;
}

function workspacePathSegments(workspacePath: string): string[] {
    // Separator-only normalize — do not host-resolve (Windows drive letters must stay parseable on any OS).
    return workspacePath.trim().replace(/\\/g, '/').split('/').filter(Boolean);
}

/**
 * True when `segments[index]` is a repositories root: `repos` (production `/workspace/repos`, or any
 * configured `QAAP_REPOS_ROOT` ending in `repos`) or the local dev root `~/.qaap/workspaces`
 * ({@link resolveQaapReposRoot}). Without the dev root, a desktop clone such as
 * `~/.qaap/workspaces/users/_dev/acme/web` had no `github:acme/web` identity and its workspace card
 * showed up next to the GitHub card of the same repository.
 */
function isQaapReposRootSegment(segments: readonly string[], index: number): boolean {
    const segment = segments[index];
    return segment === 'repos' || (segment === 'workspaces' && index > 0 && segments[index - 1] === '.qaap');
}

/** The clone whose root is exactly `segments`, anchored on the `repos` segment at `reposIndex`. */
function cloneRootAt(segments: readonly string[], reposIndex: number): QaapWorkspaceRepoClone | undefined {
    const tail = segments.slice(reposIndex + 1);
    if (tail.length === 2) {
        // `repos/users/{repo}` lands here too: the legacy flat layout with an owner literally named `users`.
        return { owner: tail[0], repo: tail[1] };
    }
    if (tail.length === 4 && tail[0] === QAAP_USER_REPOS_SEGMENT) {
        return { owner: tail[2], repo: tail[3], login: tail[1] };
    }
    return undefined;
}

/** A flat `repos/users/{x}` reading: an owner literally named `users`, or the per-user container `repos/users/{login}`. */
function isFlatUsersOwner(clone: QaapWorkspaceRepoClone): boolean {
    return !clone.login && clone.owner === QAAP_USER_REPOS_SEGMENT;
}

/** First `repos` segment, first to last, whose tail is exactly a clone root of the wanted layout. */
function exactCloneRoot(segments: readonly string[], perUser: boolean): QaapWorkspaceRepoClone | undefined {
    for (let index = 0; index < segments.length; index++) {
        const clone = isQaapReposRootSegment(segments, index) ? cloneRootAt(segments, index) : undefined;
        if (clone && !!clone.login === perUser) {
            return clone;
        }
    }
    return undefined;
}

/** The per-user clone `repos/users/{login}/{owner}/{repo}` the path is strictly below, shortest leading part first. */
function perUserCloneAbove(segments: readonly string[]): QaapWorkspaceRepoClone | undefined {
    for (let end = 5; end < segments.length; end++) {
        const clone = isQaapReposRootSegment(segments, end - 5) ? cloneRootAt(segments.slice(0, end), end - 5) : undefined;
        if (clone?.login) {
            return clone;
        }
    }
    return undefined;
}

/**
 * The clone whose ROOT is `workspacePath`: `.../repos/{owner}/{repo}` or `.../repos/users/{login}/{owner}/{repo}`,
 * and nothing below it. Every `repos` segment is tried, first to last, and the first whose tail is exactly one of
 * those layouts wins — so a repos root nested in another `repos` folder (`QAAP_REPOS_ROOT` is configurable) and an
 * owner or repository itself named `repos` both resolve; `repos/users/{repo}` is the legacy flat layout with an owner
 * named `users`. The per-user layout is preferred, and a path inside a per-user clone is never read as a flat clone
 * under a nested root (`repos/users/me/repos/web/src` is the folder `src` of `repos/web`, not the clone `web/src`).
 *
 * This and {@link parseQaapWorkspaceRepoPath} are the single parser of workspace repo paths: card identities, clone
 * roots and removal tracking must agree on it.
 */
export function parseQaapWorkspaceRepoRoot(workspacePath: string): QaapWorkspaceRepoClone | undefined {
    const clone = exactCloneRootOf(workspacePathSegments(workspacePath));
    // `{owner}/{repo}.worktrees` is the folder VS Code's "Git: Create Worktree" puts a clone's worktrees in, never a clone.
    return clone && qaapWorktreesContainerSourceName(clone.repo) ? undefined : clone;
}

function exactCloneRootOf(segments: readonly string[]): QaapWorkspaceRepoClone | undefined {
    return exactCloneRoot(segments, true)
        ?? (perUserCloneAbove(segments) ? undefined : exactCloneRoot(segments, false));
}

/**
 * `{repo}` when `name` is `{repo}.worktrees`: the sibling folder VS Code's git extension ("Git: Create Worktree")
 * creates a clone's linked worktrees in (`{owner}/{repo}.worktrees/{name}`). Such a folder is a container, never a
 * repository, and every worktree in it belongs to the clone `{owner}/{repo}`. `undefined` for any other name.
 */
export function qaapWorktreesContainerSourceName(name: string): string | undefined {
    const match = /^(.+)\.worktrees$/i.exec(name);
    const source = match?.[1];
    return source && !source.startsWith('.') ? source : undefined;
}

/**
 * The source clone of an IDE-made linked worktree whose ROOT is `workspacePath`:
 * `…/{owner}/{repo}.worktrees/{name}` resolves to the clone `{owner}/{repo}` (same layouts as
 * {@link parseQaapWorkspaceRepoRoot}). A folder below the worktree root is not its root and returns `undefined`.
 */
export function parseQaapWorkspaceWorktreeRoot(workspacePath: string): QaapWorkspaceRepoClone | undefined {
    const segments = workspacePathSegments(workspacePath);
    const name = segments[segments.length - 1];
    if (!name || name.startsWith('.')) {
        return undefined;
    }
    const container = exactCloneRootOf(segments.slice(0, -1));
    const source = container ? qaapWorktreesContainerSourceName(container.repo) : undefined;
    return container && source ? { ...container, repo: source } : undefined;
}

/**
 * A clone found for a path, read through VS Code's worktree layout: the `{repo}.worktrees` container itself is no
 * clone (`exact`), a path inside it belongs to `{repo}`.
 */
function throughWorktreesContainer(clone: QaapWorkspaceRepoClone, exact: boolean): QaapWorkspaceRepoClone | undefined {
    const source = qaapWorktreesContainerSourceName(clone.repo);
    if (!source) {
        return clone;
    }
    return exact ? undefined : { ...clone, repo: source };
}

/**
 * The clone that CONTAINS `workspacePath` (its root or any folder below it). A clone root resolves as
 * {@link parseQaapWorkspaceRepoRoot} does. Below a root the repos root is unknown: the shortest per-user clone the
 * path is below wins (`repos/users/{login}/{owner}/{repo}/repos/a/b` is inside `owner/repo`), then a flat clone,
 * anchored on the last `repos` segment as before. Unlike a clone root, `repos/users/{x}` is never read here as an
 * owner named `users`: it is also the per-user container `repos/users/{login}` (and `repos/users/{login}/{repo}/…` a
 * legacy per-user path without the owner), so it stays ambiguous rather than inventing `users/{login}`.
 * A path inside VS Code's `{owner}/{repo}.worktrees/{name}` worktree folder belongs to `{owner}/{repo}`; the
 * container folder itself is no clone.
 */
export function parseQaapWorkspaceRepoPath(workspacePath: string): QaapWorkspaceRepoClone | undefined {
    const segments = workspacePathSegments(workspacePath);
    const perUserRoot = exactCloneRoot(segments, true);
    if (perUserRoot) {
        return throughWorktreesContainer(perUserRoot, true);
    }
    const perUser = perUserCloneAbove(segments);
    if (perUser) {
        return throughWorktreesContainer(perUser, false);
    }
    const flatRoot = exactCloneRoot(segments, false);
    if (flatRoot && !isFlatUsersOwner(flatRoot)) {
        return throughWorktreesContainer(flatRoot, true);
    }
    for (let index = segments.length - 3; index >= 0; index--) {
        const clone = isQaapReposRootSegment(segments, index) ? cloneRootAt(segments.slice(0, index + 3), index) : undefined;
        if (clone) {
            // `repos/users/{x}` anchors here (the per-user container): ambiguous, never an outer `repos` reading.
            return isFlatUsersOwner(clone) ? undefined : throughWorktreesContainer(clone, index + 3 === segments.length);
        }
    }
    return undefined;
}

/**
 * Parse `owner/repo` (lower-cased) of the clone containing a workspace URI path; see {@link parseQaapWorkspaceRepoPath}.
 * Supports `.../repos/users/{login}/{owner}/{repo}` and legacy `.../repos/{owner}/{repo}`.
 */
export function parseGithubFullNameFromWorkspacePath(workspacePath: string): string | undefined {
    const clone = parseQaapWorkspaceRepoPath(workspacePath);
    return clone ? `${clone.owner}/${clone.repo}`.toLowerCase() : undefined;
}

/** Browser localStorage key suffix so caches never cross users on the same origin. */
export function qaapUserScopedStorageKey(baseKey: string, userLogin: string | undefined): string {
    if (!userLogin?.trim()) {
        return baseKey;
    }
    return `${baseKey}@${safeUserIdSegment(userLogin)}`;
}
