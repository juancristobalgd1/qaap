// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { QaapGithubOauthEndpoint } from '@theia/qaap-shared-core/lib/node/qaap-github-oauth-endpoint';
import { QaapHostedProjectResolver } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { resolveQaapConversationWorktreeRoots, resolveQaapWorktreesRoot, safeUserIdSegment } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QaapNeutralGit } from './qaap-neutral-git';
import { qaapMissingCwdError } from './qaap-missing-cwd-error';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import type { QaapPreviewVersion } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import type { QaapApplyConversationWorktreeResponse } from '../common/qaap-agent-conversation';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/** Result of provisioning an isolated worktree for a composer "New Worktree" task. */
export interface QaapConversationWorktree {
    /** Absolute path of the new worktree — used as the conversation's cwd. */
    readonly worktreePath: string;
    /** Branch backing the worktree, created at the resolved task base. */
    readonly branch: string;
}

/** Keep / merge / discard an isolated Parallel worktree (delivery mode `'parallel'`). */
export type QaapConversationWorktreeApplyAction = 'keep-branch' | 'merge' | 'none';

export interface QaapConversationWorktreeApplyInput {
    readonly worktreePath: string;
    readonly branch: string;
    /** Base repository to merge into / unregister the worktree from. */
    readonly baseCwd: string;
    readonly action: QaapConversationWorktreeApplyAction;
    /** Tenant whose worktrees root hosts the temporary integration worktree of a merge. */
    readonly ownerLogin?: string;
}

export type QaapConversationWorktreeApplyResult = QaapApplyConversationWorktreeResponse;

/**
 * Provisions isolated git worktrees for single conversations started from the composer's
 * "New Worktree" destination. Worktrees live under the OS
 * temp dir so they never pollute the repository's status, each on a fresh `qaap/worktree/*`
 * branch.
 */
@injectable()
export class QaapConversationWorktreeService {

    @inject(QaapTenantSpawnService)
    protected readonly tenantSpawn: QaapTenantSpawnService;

    /** Records which project each worktree was cut from, so a hosted push from it cannot be redirected (R3-1). */
    @inject(QaapHostedWorktreeRegistry) @optional()
    protected readonly worktreeRegistry: QaapHostedWorktreeRegistry | undefined;

    @inject(QaapHostedProjectResolver) @optional()
    protected readonly hostedProjects: QaapHostedProjectResolver | undefined;

    @inject(QaapGithubOauthEndpoint) @optional()
    protected readonly github: QaapGithubOauthEndpoint | undefined;

    async previewVersion(cwd: string): Promise<QaapPreviewVersion | undefined> {
        const revision = (await this.git(cwd, ['rev-parse', 'HEAD'], true).catch(() => '')).trim();
        if (!revision) {
            return undefined;
        }
        const branch = await this.currentBranch(cwd, true);
        const defaultRef = await this.remoteDefaultRef(cwd);
        const behindBy = defaultRef
            ? await this.git(cwd, ['rev-list', '--count', `HEAD..${defaultRef}`], true)
                .then(out => Number.parseInt(out.trim(), 10))
                .catch(() => Number.NaN)
            : Number.NaN;
        if (!defaultRef || !Number.isInteger(behindBy)) {
            return { revision, branch, source: 'workspace' };
        }
        return { revision, branch, source: 'workspace', defaultBranch: defaultRef.slice('origin/'.length), behindBy };
    }

    /** Remote default branch as `origin/<name>`, read from local refs only (no network). */
    protected async remoteDefaultRef(cwd: string): Promise<string | undefined> {
        const fromRemoteHead = (await this.git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], true)
            .catch(() => '')).trim();
        if (fromRemoteHead) {
            return fromRemoteHead;
        }
        for (const name of ['main', 'master']) {
            const found = (await this.git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`], true)
                .catch(() => '')).trim();
            if (found) {
                return `origin/${name}`;
            }
        }
        return undefined;
    }

    async create(baseCwd: string, ownerLogin?: string, base?: { ref?: string; token?: string }): Promise<QaapConversationWorktree> {
        const cwd = path.resolve(baseCwd ?? '');
        if (!path.isAbsolute(cwd) || !this.isDirectory(cwd)) {
            throw qaapMissingCwdError(baseCwd);
        }
        await this.assertGitRepo(cwd);
        const slug = randomUUID().slice(0, 8);
        const branch = `qaap/worktree/${slug}`;
        const worktreePath = this.tenantWorktreePath(ownerLogin, slug);
        // SEC-1/C-3: run `git worktree add` (which checks out the base, applying tenant-controlled
        // clean/smudge filters) UNDER THE TENANT UID, so any filter/hook runs as the tenant, not root,
        // and the new worktree is tenant-owned. Provision the worktree parent tenant-owned first so the
        // dropped git can create the slug dir. No-op in dev / when uid-per-user is off (plain git).
        await this.ensureTenantContainerReady(cwd);
        this.tenantSpawn.provisionTenantDir(cwd, path.dirname(worktreePath));
        const fetchedRef = `refs/qaap/task-base/${slug}`;
        try {
            const start = base ? await this.resolveTaskBase(cwd, ownerLogin, base.ref, base.token, fetchedRef) : 'HEAD';
            await this.mutatingGit(cwd, ['worktree', 'add', '-b', branch, worktreePath, start]);
        } finally {
            if (base) {
                await this.mutatingGit(cwd, ['update-ref', '-d', fetchedRef]).catch(() => undefined);
            }
        }
        if (ownerLogin?.trim()) {
            this.worktreeRegistry?.register(ownerLogin.trim(), cwd, worktreePath);
        }
        return { worktreePath, branch };
    }

    protected async resolveTaskBase(cwd: string, login: string | undefined, selection: string | undefined,
        token: string | undefined, fetchedRef: string): Promise<string> {
        const selected = selection?.trim();
        const resolve = async (ref: string): Promise<string> =>
            (await this.git(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
        if (selected === 'HEAD' || selected?.startsWith('refs/heads/') || (selected && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(selected))) {
            return resolve(selected).catch(() => {
                throw new Error(nls.localize('qaap/taskBase/missingCommit', 'The selected task base does not exist in this checkout.'));
            });
        }
        const remoteBranch = selected ? `refs/heads/${selected}` : undefined;
        if (remoteBranch) {
            await this.git(cwd, ['check-ref-format', remoteBranch]).catch(() => {
                throw new Error(nls.localize('qaap/taskBase/invalidBranch', 'Enter a valid Git branch name for the task base.'));
            });
        }
        try {
            const project = isQaapHostedEnvironment()
                ? await this.hostedProjects?.resolve(login, cwd, (dir, args) => this.git(dir, args))
                : undefined;
            if (project && login) {
                if (!this.github) {
                    throw new Error('Hosted Git fetch is unavailable.');
                }
                await this.github.fetchHostedTaskBase(project, login, token, remoteBranch, fetchedRef);
            } else {
                const remotes = (await this.git(cwd, ['remote'])).trim().split('\n').filter(Boolean);
                const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
                if (!remote) {
                    if (remotes.length > 1) {
                        throw new Error('No primary remote');
                    }
                    return await resolve(remoteBranch ?? 'HEAD');
                }
                await this.mutatingGit(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--', remote,
                    `+${remoteBranch ?? 'HEAD'}:${fetchedRef}`], false, 30_000);
            }
            return await resolve(fetchedRef);
        } catch {
            if (!selected) {
                console.warn('[qaap-task-base] fetch failed, starting the worktree from HEAD');
                return resolve('HEAD');
            }
            throw new Error(nls.localize('qaap/taskBase/unavailable',
                'Could not resolve the latest task base. Check the Git remote or choose an available local branch or commit.'));
        }
    }

    /**
     * `{worktreesRoot}/{tenant}/{name}`. Uses the same tenant segment as the repos root (safeUserIdSegment)
     * so the uid registry keys and the tenant-root isolation line up between repos and worktrees (SEC-1).
     */
    protected tenantWorktreePath(ownerLogin: string | undefined, name: string): string {
        const tenant = ownerLogin?.trim() ? safeUserIdSegment(ownerLogin.trim()) : '__anonymous__';
        return path.join(resolveQaapWorktreesRoot(), tenant, name);
    }

    /**
     * Apply Keep / Merge / Discard to one isolated Parallel worktree.
     */
    async apply(input: QaapConversationWorktreeApplyInput): Promise<QaapConversationWorktreeApplyResult> {
        const worktreePath = path.resolve(input.worktreePath ?? '');
        const baseCwd = path.resolve(input.baseCwd ?? '');
        const branch = input.branch.trim();
        if (!branch) {
            throw new Error('A worktree branch is required.');
        }
        if (!path.isAbsolute(baseCwd) || !this.isDirectory(baseCwd)) {
            throw new Error('A valid absolute base repository directory is required.');
        }
        await this.assertGitRepo(baseCwd);

        if (input.action === 'none') {
            await this.ensureTenantContainerReady(baseCwd);
            await this.removeWorktree(baseCwd, worktreePath).catch(() => undefined);
            await this.deleteBranch(baseCwd, branch).catch(() => undefined);
            return { ok: true, branch };
        }

        // SEC-1: commit writes objects into the shared base-repo .git; merge checks out into
        // the base tree. Both must run as the tenant uid over a tenant-owned base repo.
        await this.ensureTenantContainerReady(baseCwd);
        if (this.isDirectory(worktreePath)) {
            await this.commitWorktree(worktreePath, `qaap: parallel fork ${branch}`);
        } else if (input.action === 'merge') {
            return { ok: false, error: 'The isolated worktree is no longer on disk.' };
        }

        if (input.action === 'merge') {
            const merged = await this.mergeBranchSafely(baseCwd, branch, input.ownerLogin);
            if (!merged.ok) {
                return merged;
            }
            await this.removeWorktree(baseCwd, worktreePath).catch(() => undefined);
            await this.deleteBranch(baseCwd, branch).catch(() => undefined);
            return { ok: true, branch };
        }

        await this.removeWorktree(baseCwd, worktreePath).catch(() => undefined);
        return { ok: true, branch };
    }

    /**
     * Merge `branch` into the branch checked out in `baseCwd` without ever leaving the base tree half-merged.
     * The `--no-ff` merge runs in a temporary integration worktree detached at the target tip T; only a clean
     * merge commit M is then landed from the base tree with `merge --ff-only M`, which refuses atomically
     * (no file touched) when the target moved past T or local changes would be overwritten. Any refusal
     * leaves the base tree, the target branch and `branch` untouched; the integration worktree is always removed.
     */
    async mergeBranchSafely(baseCwd: string, branch: string, ownerLogin?: string, options: { readonly neutralGit?: boolean } = {}): Promise<QaapApplyConversationWorktreeResponse> {
        const neutral = options.neutralGit === true;
        await this.ensureTenantContainerReady(baseCwd);
        const target = await this.currentBranch(baseCwd, neutral);
        if (!target) {
            return { ok: false, reason: 'detached', error: 'The repository is not on a branch (detached HEAD). Check out a branch, then merge again.' };
        }
        const tip = await this.headCommit(baseCwd, neutral);
        const integrationPath = this.tenantWorktreePath(ownerLogin, `integration-${randomUUID().slice(0, 8)}`);
        this.tenantSpawn.provisionTenantDir(baseCwd, path.dirname(integrationPath));
        try {
            await this.mutatingGit(baseCwd, ['worktree', 'add', '--detach', integrationPath, tip], neutral);
            try {
                // --no-ff always creates a merge commit; identity must be set explicitly
                // (Windows CI runners often have no user.name / user.email configured).
                await this.mutatingGit(integrationPath, [
                    '-c', 'user.email=qaap@local', '-c', 'user.name=qaap',
                    'merge', '--no-ff', '--no-edit', branch,
                ], neutral);
            } catch (error) {
                const conflicts = (await this.git(integrationPath, ['diff', '--name-only', '--diff-filter=U'], neutral).catch(() => ''))
                    .split('\n').map(line => line.trim()).filter(Boolean);
                await this.mutatingGit(integrationPath, ['merge', '--abort'], neutral).catch(() => undefined);
                return conflicts.length
                    ? { ok: false, reason: 'conflict', conflicts, error: `Merge conflicts in ${conflicts.join(', ')}. Nothing was changed.` }
                    : { ok: false, error: `Merge failed (nothing was changed): ${this.errorMessage(error)}` };
            }
            const merge = await this.headCommit(integrationPath, neutral);
            const moved = { ok: false, reason: 'target-moved', error: `"${target}" changed while merging. Nothing was changed; merge again.` } as const;
            if (await this.currentBranch(baseCwd, neutral) !== target || await this.headCommit(baseCwd, neutral) !== tip) {
                return moved;
            }
            try {
                await this.mutatingGit(baseCwd, ['merge', '--ff-only', merge], neutral);
            } catch {
                // HEAD still at T: --ff-only refused because local changes would be overwritten (locale-independent check).
                return await this.headCommit(baseCwd, neutral) !== tip ? moved : {
                    ok: false,
                    reason: 'local-changes',
                    error: 'Your uncommitted changes would be overwritten by the merge. Commit or stash them, then merge again.',
                };
            }
            return { ok: true, branch };
        } finally {
            await this.removeWorktree(baseCwd, integrationPath, neutral).catch(() => undefined);
            await this.mutatingGit(baseCwd, ['worktree', 'prune'], neutral).catch(() => undefined);
        }
    }

    /** Branch checked out in `cwd`, or undefined when HEAD is detached. */
    protected async currentBranch(cwd: string, neutral = false): Promise<string | undefined> {
        return (await this.git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'], neutral).catch(() => '')).trim() || undefined;
    }

    protected async headCommit(cwd: string, neutral = false): Promise<string> {
        return (await this.git(cwd, ['rev-parse', 'HEAD'], neutral)).trim();
    }

    /**
     * Best-effort removal of the worktree + branch of a deleted conversation. Refuses (returns false)
     * unless `worktreePath` is exactly `{worktreesRoot}/{tenant}/{slug}` under the qaap worktrees root
     * (never a symlink, never the base checkout) and `branch` is a `qaap/worktree/*` branch.
     * Never throws: failures are logged.
     */
    async removeForDeletedConversation(input: { worktreePath: string; branch: string; baseCwd: string }): Promise<boolean> {
        try {
            const worktreePath = path.resolve(input.worktreePath ?? '');
            const baseCwd = path.resolve(input.baseCwd ?? '');
            const branch = (input.branch ?? '').trim();
            if (!this.isManagedWorktreePath(worktreePath) || !branch.startsWith('qaap/worktree/')
                || worktreePath === baseCwd || !this.isDirectory(baseCwd)) {
                return false;
            }
            await this.ensureTenantContainerReady(baseCwd);
            await this.removeWorktree(baseCwd, worktreePath).catch(error =>
                console.warn(`[qaap-worktree] could not remove ${worktreePath}: ${this.errorMessage(error)}`));
            await this.mutatingGit(baseCwd, ['worktree', 'prune']).catch(() => undefined);
            await this.deleteBranch(baseCwd, branch).catch(() => undefined);
            return true;
        } catch (error) {
            console.warn(`[qaap-worktree] cleanup failed: ${this.errorMessage(error)}`);
            return false;
        }
    }

    /**
     * True only for `{root}/{tenant}/{slug}` below a qaap worktrees root (the current one, or the temp-dir root of a
     * worktree made before the move), not a symlink.
     */
    protected isManagedWorktreePath(worktreePath: string): boolean {
        if (!path.isAbsolute(worktreePath)) {
            return false;
        }
        const inside = resolveQaapConversationWorktreeRoots().some(root => {
            const relative = path.relative(path.resolve(root), worktreePath);
            const segments = relative.split(path.sep);
            return relative !== '' && !path.isAbsolute(relative)
                && segments.length === 2 && segments.every(segment => segment !== '' && segment !== '..');
        });
        if (!inside) {
            return false;
        }
        try {
            return !fs.lstatSync(worktreePath).isSymbolicLink();
        } catch {
            return true; // already gone: prune + branch delete are still harmless
        }
    }

    protected async commitWorktree(worktreePath: string, message: string): Promise<void> {
        const status = await this.git(worktreePath, ['status', '--porcelain']);
        if (!status.trim()) {
            return;
        }
        await this.mutatingGit(worktreePath, ['add', '-A']);
        await this.mutatingGit(worktreePath, [
            '-c', 'user.email=qaap@local', '-c', 'user.name=qaap',
            'commit', '--no-verify', '-m', message,
        ]);
    }

    protected async removeWorktree(cwd: string, worktreePath: string, neutral = false): Promise<void> {
        this.worktreeRegistry?.unregister(worktreePath);
        await this.mutatingGit(cwd, ['worktree', 'remove', '--force', worktreePath], neutral);
    }

    protected async deleteBranch(cwd: string, branch: string): Promise<void> {
        await this.mutatingGit(cwd, ['branch', '-D', branch]);
    }

    protected errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    /** Run a MUTATING git over the tenant repo under the tenant uid (setpriv). See QaapTenantSpawnService. */
    protected async mutatingGit(cwd: string, args: string[], neutral = false, timeout?: number): Promise<string> {
        const { file, args: argv, env } = this.neutralInvocation(cwd, args, neutral);
        const { stdout } = await execFileAsync(file, argv, { maxBuffer: GIT_MAX_BUFFER, timeout, ...(env ? { env } : {}) });
        return stdout;
    }

    /**
     * The tenant-wrapped git invocation. `neutral` runs it without the user's global/system config (see
     * `QaapNeutralGit`), for callers that vetted only the repository's own config; the environment goes to the
     * tenant transport explicitly too, since `docker exec` does not inherit it.
     */
    protected neutralInvocation(cwd: string, args: string[], neutral: boolean): { file: string; args: string[]; env?: NodeJS.ProcessEnv } {
        if (!neutral) {
            const wrapped = this.tenantSpawn.wrapGitForTenant(cwd, args);
            return { file: wrapped.file, args: wrapped.args };
        }
        const env = QaapNeutralGit.env();
        const wrapped = this.tenantSpawn.wrapGitForTenant(cwd, [...QaapNeutralGit.ARGS, ...args], QaapNeutralGit.forwardedEnv(env));
        return { file: wrapped.file, args: wrapped.args, env };
    }

    protected async ensureTenantContainerReady(cwd: string): Promise<void> {
        const spawn = this.tenantSpawn as QaapTenantSpawnService & {
            prepareTenantIsolationAsync?: (target: string) => Promise<void>;
        };
        if (typeof spawn.prepareTenantIsolationAsync === 'function') {
            await spawn.prepareTenantIsolationAsync(cwd);
        } else {
            spawn.prepareTenantIsolation?.(cwd);
        }
    }

    protected async assertGitRepo(cwd: string): Promise<void> {
        try {
            await this.git(cwd, ['rev-parse', '--is-inside-work-tree']);
        } catch {
            throw new Error('Worktree tasks need the project to be a git repository.');
        }
    }

    protected async git(cwd: string, args: string[], neutral = false): Promise<string> {
        // Read-only Git must use the same tenant boundary as worktree mutations. Git may still load
        // repository config, extensions, and filter metadata for a status/rev-parse query.
        await this.ensureTenantContainerReady(cwd);
        const { file, args: argv, env } = this.neutralInvocation(cwd, args, neutral);
        const { stdout } = await execFileAsync(file, argv, { maxBuffer: GIT_MAX_BUFFER, ...(env ? { env } : {}) });
        return stdout;
    }

    protected isDirectory(p: string): boolean {
        try {
            return fs.statSync(p).isDirectory();
        } catch {
            return false;
        }
    }
}
