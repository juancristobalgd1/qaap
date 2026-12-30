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
import { collectQaapShortCommand } from './qaap-tenant-short-command';
import { QaapNeutralGit } from './qaap-neutral-git';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';
import { qaapGitCommitIdentityArgs, resolveQaapGitCommitIdentity, type QaapGitCommitIdentity } from './qaap-git-commit-identity';
import { qaapMissingCwdError } from './qaap-missing-cwd-error';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import type { QaapPreviewVersion } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import { extractComposerAttachmentFilePaths } from '@theia/qaap-shared-core/lib/common/qaap-composer-attachment-prompt';
import { QAAP_COMPOSER_ATTACHMENTS_DIR, QAAP_COMPOSER_ATTACHMENTS_GITIGNORE } from '@theia/qaap-shared-core/lib/common/qaap-composer-attachment-store';
import type { QaapApplyConversationWorktreeResponse } from '../common/qaap-agent-conversation';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

/** Largest single composer attachment copied into a worktree (see {@link QaapConversationWorktreeService.seedComposerAttachments}). */
export const QAAP_WORKTREE_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Most bytes one seeding pass copies; attachments past it are skipped (they stay in the source project). */
export const QAAP_WORKTREE_ATTACHMENTS_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** Most distinct attachments one seeding pass looks at. */
const MAX_WORKTREE_ATTACHMENTS = 64;
/** `.qaap-attachments/<id>/<name>`: the id the composer generates, one plain file name. */
const ATTACHMENT_RELATIVE_PATH_PATTERN = /^\.qaap-attachments\/([\w-]{1,32})\/([^/\\\u0000-\u001f]{1,255})$/;
const WORKTREE_COW_LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'] as const;
const WORKTREE_COW_TIMEOUT_MS = 30_000;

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

    /** The owner's Git preferences: the commit author of the commits that reach the user's branch. */
    @inject(QaapGitPreferencesStore) @optional()
    protected readonly gitPreferences: QaapGitPreferencesStore | undefined;

    /** Single-flight deduplication for concurrent missing-worktree restores targeting the same path. */
    protected readonly pendingRestores = new Map<string, Promise<'exists' | 'restored' | 'unavailable'>>();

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
        await this.seedNodeModulesCopyOnWrite(cwd, worktreePath);
        return { worktreePath, branch };
    }

    /**
     * Local-only best-effort Copy-on-Write clone of `node_modules` from `baseCwd` into the newly
     * provisioned worktree so parallel local agents do not each spend 2-5 min and ~1.5 GiB running
     * `npm ci`.
     *
     * Guards:
     * - Never runs in hosted multi-tenant mode (preserves tenant isolation boundaries).
     * - Opt-out via `QAAP_WORKTREE_COW_DEPS=0|false|off`.
     * - Uses true CoW only (`cp -cR` on macOS APFS, `cp --reflink=always -a` on Linux); never does
     *   a deep byte copy, so unsupported filesystems/platforms are a fast no-op.
     * - Requires `baseCwd/node_modules` to be a real directory (not a symlink), `node_modules` to
     *   be gitignored in the worktree (so Keep/Merge never stages it), and a JS lockfile that
     *   matches byte-for-byte between `baseCwd` and `worktreePath`.
     */
    protected async seedNodeModulesCopyOnWrite(baseCwd: string, worktreePath: string): Promise<boolean> {
        if (isQaapHostedEnvironment() || /^(0|false|off)$/i.test(process.env.QAAP_WORKTREE_COW_DEPS?.trim() ?? '')) {
            return false;
        }
        const started: string[] = [];
        try {
            if (!await this.lockfilesMatch(baseCwd, worktreePath)) {
                return false;
            }
            const relativeDirs = await this.nodeModulesDirs(baseCwd);
            if (!relativeDirs) {
                return false;
            }
            for (const relativeDir of relativeDirs) {
                const stat = await fs.promises.lstat(path.join(baseCwd, relativeDir));
                if (!stat.isDirectory() || fs.existsSync(path.join(worktreePath, relativeDir))
                    || !await this.isPathGitIgnored(worktreePath, `${relativeDir}/`)) {
                    return false;
                }
            }
            for (const relativeDir of relativeDirs) {
                const target = path.join(worktreePath, relativeDir);
                const copy = this.cowCopyCommand(path.join(baseCwd, relativeDir), target);
                if (!copy) {
                    return false;
                }
                started.push(target);
                await execFileAsync(copy.cmd, copy.args, { timeout: WORKTREE_COW_TIMEOUT_MS });
            }
            return true;
        } catch {
            // Only remove what this attempt created: the checkout may track its own `node_modules`.
            for (const target of started) {
                await fs.promises.rm(target, { recursive: true, force: true }).catch(() => undefined);
            }
            return false;
        }
    }

    protected cowCopyCommand(source: string, target: string): { readonly cmd: string; readonly args: string[] } | undefined {
        if (process.platform === 'darwin') {
            return { cmd: 'cp', args: ['-cR', source, target] };
        }
        if (process.platform === 'linux') {
            return { cmd: 'cp', args: ['--reflink=always', '-a', source, target] };
        }
        return undefined;
    }

    /**
     * Every `node_modules` directory of the installation, the root one first. npm workspaces keep the versions that
     * they cannot hoist in `<workspace>/node_modules`; without those, imports would resolve to the wrong version.
     * Undefined for the workspaces of other package managers, whose layout the lockfile does not list this way.
     */
    protected async nodeModulesDirs(baseCwd: string): Promise<string[] | undefined> {
        const lockfile = path.join(baseCwd, 'package-lock.json');
        if (fs.existsSync(lockfile)) {
            const lock: { packages?: Record<string, unknown> } = JSON.parse(await fs.promises.readFile(lockfile, 'utf8'));
            const nested = Object.keys(lock.packages ?? {})
                .map(key => key.substring(0, key.indexOf('node_modules/')))
                .filter(workspace => workspace && fs.existsSync(path.join(baseCwd, workspace, 'node_modules')))
                .map(workspace => `${workspace}node_modules`);
            return [...new Set(['node_modules', ...nested])];
        }
        const manifest: { workspaces?: unknown } = JSON.parse(await fs.promises.readFile(path.join(baseCwd, 'package.json'), 'utf8'));
        return manifest.workspaces || fs.existsSync(path.join(baseCwd, 'pnpm-workspace.yaml')) ? undefined : ['node_modules'];
    }

    /** Whether both checkouts have the same lockfiles, and at least one: without it nothing proves the versions. */
    protected async lockfilesMatch(baseCwd: string, worktreePath: string): Promise<boolean> {
        let matched = false;
        for (const name of WORKTREE_COW_LOCKFILES) {
            const source = path.join(baseCwd, name);
            const target = path.join(worktreePath, name);
            const exists = fs.existsSync(source);
            if (exists !== fs.existsSync(target)) {
                return false;
            }
            if (exists) {
                const [sourceContent, targetContent] = await Promise.all([fs.promises.readFile(source), fs.promises.readFile(target)]);
                if (!sourceContent.equals(targetContent)) {
                    return false;
                }
                matched = true;
            }
        }
        return matched;
    }

    protected async isPathGitIgnored(worktreePath: string, relativePath: string): Promise<boolean> {
        try {
            await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', worktreePath, 'check-ignore', '-q', '--', relativePath], {
                timeout: 10_000,
            });
            return true;
        } catch {
            return false;
        }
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
     * Copies the composer attachments that `texts` reference (`.qaap-attachments/<id>/<name>`, see
     * `qaap-composer-attachment-store.ts`) from the source project `baseCwd` into the worktree at the same relative
     * path. The composer stores them in the project's git-ignored folder, which a worktree does not carry, and the
     * agent may only read inside its worktree (Tool Gate containment, task sandbox mounts). Idempotent (a copy of the
     * same size is kept), bounded ({@link QAAP_WORKTREE_ATTACHMENT_MAX_BYTES} per file,
     * {@link QAAP_WORKTREE_ATTACHMENTS_MAX_TOTAL_BYTES} per pass), and never throws: a failure is logged and the turn
     * runs without that file.
     *
     * The agent can write both trees and the backend may be root, so nothing here follows a link: a source must be a
     * regular file whose canonical path is exactly `<baseCwd>/.qaap-attachments/<id>/<name>`, every destination folder
     * a real directory, and each copy lands through a fresh temp file renamed into place. The folder gets its own
     * `.gitignore` of `*`, so Keep/Merge (`git add -A`) never commits a copy and a merge never brings one back to the
     * project; removing the worktree removes them with it.
     */
    async seedComposerAttachments(baseCwd: string, worktreePath: string, texts: readonly string[]): Promise<void> {
        try {
            const references = this.composerAttachmentReferences(texts);
            if (references.length > 0) {
                await this.copyComposerAttachments(path.resolve(baseCwd), path.resolve(worktreePath), references);
            }
        } catch (error) {
            console.warn(`[qaap-worktree] could not copy composer attachments into ${worktreePath}: ${this.errorMessage(error)}`);
        }
    }

    /**
     * `[id, name]` of each distinct, well-formed `.qaap-attachments/<id>/<name>` reference in `texts`, newest message
     * first: the {@link MAX_WORKTREE_ATTACHMENTS} cap and the copy budget then keep the current turn's attachments
     * instead of a long history's oldest ones (`texts` is chronological).
     */
    protected composerAttachmentReferences(texts: readonly string[]): Array<readonly [string, string]> {
        const marker = `${QAAP_COMPOSER_ATTACHMENTS_DIR}/`;
        const seen = new Set<string>();
        const references: Array<readonly [string, string]> = [];
        for (let index = texts.length - 1; index >= 0; index--) {
            const text = texts[index];
            if (typeof text !== 'string' || !text.includes(marker)) {
                continue;
            }
            for (const candidate of extractComposerAttachmentFilePaths(text)) {
                const relative = candidate.startsWith('./') ? candidate.slice(2) : candidate;
                const match = ATTACHMENT_RELATIVE_PATH_PATTERN.exec(relative);
                if (!match || match[2] === '.' || match[2] === '..' || seen.has(relative)) {
                    continue;
                }
                seen.add(relative);
                references.push([match[1], match[2]]);
                if (references.length >= MAX_WORKTREE_ATTACHMENTS) {
                    return references;
                }
            }
        }
        return references;
    }

    protected async copyComposerAttachments(baseCwd: string, worktreePath: string, references: ReadonlyArray<readonly [string, string]>): Promise<void> {
        const sourceRoot = await this.realDirectory(path.join(baseCwd, QAAP_COMPOSER_ATTACHMENTS_DIR));
        if (!sourceRoot) {
            return;
        }
        const worktree = await fs.promises.realpath(worktreePath);
        if (worktree === path.dirname(sourceRoot)) {
            return; // the conversation runs in the project itself
        }
        const targetRoot = path.join(worktree, QAAP_COMPOSER_ATTACHMENTS_DIR);
        const createdDirectories: string[] = [];
        const writtenFiles: string[] = [];
        const limits = this.composerAttachmentLimits();
        let budget = limits.totalBytes;
        try {
            for (const [id, name] of references) {
                const relative = `${QAAP_COMPOSER_ATTACHMENTS_DIR}/${id}/${name}`;
                const handle = await this.openAttachmentSource(path.join(sourceRoot, id, name));
                if (!handle) {
                    continue; // missing, a link or not a regular file: the agent is told it is unavailable
                }
                try {
                    const { size } = await handle.stat();
                    if (size > limits.fileBytes || size > budget) {
                        console.warn(`[qaap-worktree] not copying ${relative} into ${worktree}: ${size} bytes is over the attachment limit`);
                        continue;
                    }
                    await this.ensureAttachmentsFolder(targetRoot, createdDirectories, writtenFiles);
                    const targetDirectory = path.join(targetRoot, id);
                    await this.ensureRealDirectory(targetDirectory, createdDirectories);
                    const target = path.join(targetDirectory, name);
                    if (await this.isFileOfSize(target, size)) {
                        continue;
                    }
                    const data = await handle.readFile();
                    if (data.length > limits.fileBytes || data.length > budget) {
                        continue;
                    }
                    budget -= data.length;
                    await this.writeFileWithoutFollowingLinks(target, data);
                    writtenFiles.push(target);
                } catch (error) {
                    console.warn(`[qaap-worktree] could not copy ${relative} into ${worktree}: ${this.errorMessage(error)}`);
                } finally {
                    await handle.close().catch(() => undefined);
                }
            }
        } finally {
            await this.grantSeededAttachmentAccess(worktree, createdDirectories, writtenFiles);
        }
    }

    /** Size limits of one seeding pass; overridable in tests. */
    protected composerAttachmentLimits(): { readonly fileBytes: number; readonly totalBytes: number } {
        return { fileBytes: QAAP_WORKTREE_ATTACHMENT_MAX_BYTES, totalBytes: QAAP_WORKTREE_ATTACHMENTS_MAX_TOTAL_BYTES };
    }

    /** Canonical path of `dir` when it is a real directory (not a link to one), else undefined. */
    protected async realDirectory(dir: string): Promise<string | undefined> {
        try {
            const stat = await fs.promises.lstat(dir);
            return stat.isDirectory() ? await fs.promises.realpath(dir) : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Opens `source` (a path built from canonical segments) for reading only when it is a regular file with a single
     * hard link, reached through no symbolic link: its canonical path must be itself, the open refuses a final link, and on Linux the opened descriptor must
     * still point there (a folder swapped for a link in between is caught).
     */
    protected async openAttachmentSource(source: string): Promise<fs.promises.FileHandle | undefined> {
        try {
            if (await fs.promises.realpath(source) !== source) {
                return undefined;
            }
            const handle = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
            try {
                // A second hard link could be the agent's way to a file it cannot read itself: the composer writes one.
                const stat = await handle.stat();
                if (stat.isFile() && stat.nlink === 1 && await this.isOpenedAt(handle, source)) {
                    return handle;
                }
            } catch {
                // closed below
            }
            await handle.close().catch(() => undefined);
            return undefined;
        } catch {
            return undefined;
        }
    }

    /** Whether the descriptor still names `expected` (Linux `/proc/self/fd`); true where that cannot be checked. */
    protected async isOpenedAt(handle: fs.promises.FileHandle, expected: string): Promise<boolean> {
        if (process.platform !== 'linux') {
            return true;
        }
        try {
            return await fs.promises.readlink(`/proc/self/fd/${handle.fd}`) === expected;
        } catch {
            return !fs.existsSync('/proc/self/fd');
        }
    }

    /** `<worktree>/.qaap-attachments` as a real directory with its `.gitignore` of `*` (written only when absent). */
    protected async ensureAttachmentsFolder(targetRoot: string, createdDirectories: string[], writtenFiles: string[]): Promise<void> {
        await this.ensureRealDirectory(targetRoot, createdDirectories);
        const gitignore = path.join(targetRoot, '.gitignore');
        try {
            await fs.promises.lstat(gitignore);
            return;
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw error;
            }
        }
        await this.writeFileWithoutFollowingLinks(gitignore, Buffer.from(QAAP_COMPOSER_ATTACHMENTS_GITIGNORE, 'utf8'));
        writtenFiles.push(gitignore);
    }

    /** Creates `dir` (its parent is already verified) or checks it is a real directory; never follows a link. */
    protected async ensureRealDirectory(dir: string, createdDirectories: string[]): Promise<void> {
        try {
            if (!(await fs.promises.lstat(dir)).isDirectory()) {
                throw new Error(`${dir} is not a plain directory`);
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw error;
            }
            await fs.promises.mkdir(dir);
            createdDirectories.push(dir);
        }
        if (await fs.promises.realpath(dir) !== dir) {
            throw new Error(`${dir} is not a plain directory`);
        }
    }

    protected async isFileOfSize(file: string, size: number): Promise<boolean> {
        try {
            const stat = await fs.promises.lstat(file);
            return stat.isFile() && stat.size === size;
        } catch {
            return false;
        }
    }

    /**
     * Writes `data` to a fresh temp file next to `target` (exclusive create, no link followed, verified on Linux) and
     * renames it over `target`: a link planted at `target` is replaced, never written through.
     */
    protected async writeFileWithoutFollowingLinks(target: string, data: Uint8Array): Promise<void> {
        const temp = path.join(path.dirname(target), `.qaap-${randomUUID().slice(0, 12)}.tmp`);
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
        const handle = await fs.promises.open(temp, flags, 0o644);
        try {
            if (!await this.isOpenedAt(handle, temp)) {
                throw new Error(`${path.dirname(target)} changed while copying`);
            }
            await handle.writeFile(data);
            await handle.chmod(0o644);
            await handle.close();
            await fs.promises.rename(temp, target);
        } catch (error) {
            await handle.close().catch(() => undefined);
            await fs.promises.unlink(temp).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Lets the agent read (and the worktree removal delete) what a root backend just created: on a tenant backend the
     * new folders get the agent's workspace grant (files are 0644 and inherit the folder's default entries); with
     * uid-per-user they are handed to the tenant uid, like the worktree itself. A no-op for a non-root backend.
     */
    protected async grantSeededAttachmentAccess(worktree: string, directories: readonly string[], files: readonly string[]): Promise<void> {
        if (directories.length === 0 && files.length === 0) {
            return;
        }
        try {
            if (this.tenantSpawn.isAgentWorkspaceDirectoryGrantApplicable?.()) {
                this.tenantSpawn.grantAgentWorkspaceDirectories(worktree, directories);
                return;
            }
            if (!this.isProcessRoot()) {
                return;
            }
            const { uid, gid } = this.tenantSpawn.resolveSpawnIdentity(worktree);
            if (uid === undefined) {
                return;
            }
            for (const entry of [...directories, ...files]) {
                await fs.promises.lchown(entry, uid, gid ?? uid);
            }
        } catch (error) {
            console.warn(`[qaap-security] could not give the agent access to the attachments copied into ${worktree}: ${this.errorMessage(error)}`);
        }
    }

    /** Whether the backend runs as root (and must hand what it writes to the agent uid). Overridable in tests. */
    protected isProcessRoot(): boolean {
        return typeof process.getuid === 'function' && process.getuid() === 0;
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
            await this.commitWorktree(worktreePath, `qaap: parallel fork ${branch}`, input.ownerLogin);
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
                    ...qaapGitCommitIdentityArgs(this.commitIdentity(ownerLogin)),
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
     * With `keepIfDirty`, a worktree with uncommitted changes is left in place (returns false).
     * Never throws: failures are logged.
     */
    async removeForDeletedConversation(input: { worktreePath: string; branch: string; baseCwd: string; keepIfDirty?: boolean }): Promise<boolean> {
        try {
            const worktreePath = path.resolve(input.worktreePath ?? '');
            const baseCwd = path.resolve(input.baseCwd ?? '');
            const branch = (input.branch ?? '').trim();
            if (!this.isManagedWorktreePath(worktreePath) || !branch.startsWith('qaap/worktree/')
                || worktreePath === baseCwd || !this.isDirectory(baseCwd)) {
                return false;
            }
            if (input.keepIfDirty && this.isDirectory(worktreePath)) {
                // Uncommitted work (or a status we cannot read) is the user's: keep the worktree and its branch.
                const status = await this.git(worktreePath, ['status', '--porcelain']).catch(() => undefined);
                if (status === undefined || status.trim().length > 0) {
                    return false;
                }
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
     * Recreates a managed conversation worktree whose directory vanished (for example under an
     * ephemeral container temp root after a redeploy) while its branch still lives in `baseCwd`
     * (locally or at `origin/<branch>`). Re-registers the worktree in {@link worktreeRegistry}.
     */
    async restoreWorktree(input: {
        readonly worktreePath: string;
        readonly branch: string;
        readonly baseCwd: string;
        readonly ownerLogin?: string;
        /**
         * Commit the branch is cut from when neither the local branch nor `origin/<branch>` exists any more (for example a
         * worktree whose branch was deleted after its change was applied). Must be a full or abbreviated-to-40+ commit id.
         */
        readonly startPoint?: string;
    }): Promise<'exists' | 'restored' | 'unavailable'> {
        const key = path.resolve(input.worktreePath ?? '');
        const existing = this.pendingRestores.get(key);
        if (existing) {
            return existing;
        }
        const promise = this.restoreWorktreeOnce(input).finally(() => {
            if (this.pendingRestores.get(key) === promise) {
                this.pendingRestores.delete(key);
            }
        });
        this.pendingRestores.set(key, promise);
        return promise;
    }

    protected async restoreWorktreeOnce(input: {
        readonly worktreePath: string;
        readonly branch: string;
        readonly baseCwd: string;
        readonly ownerLogin?: string;
        readonly startPoint?: string;
    }): Promise<'exists' | 'restored' | 'unavailable'> {
        try {
            const worktreePath = path.resolve(input.worktreePath ?? '');
            const baseCwd = path.resolve(input.baseCwd ?? '');
            const branch = (input.branch ?? '').trim();
            if (!branch || !this.isManagedWorktreePath(worktreePath) || worktreePath === baseCwd) {
                return 'unavailable';
            }
            if (this.isDirectory(worktreePath)) {
                if (input.ownerLogin?.trim() && this.isDirectory(baseCwd)) {
                    this.worktreeRegistry?.register(input.ownerLogin.trim(), baseCwd, worktreePath);
                }
                return 'exists';
            }
            if (!this.isDirectory(baseCwd)) {
                return 'unavailable';
            }
            await this.assertGitRepo(baseCwd);
            const validBranch = await this.git(baseCwd, ['check-ref-format', `refs/heads/${branch}`])
                .then(() => true)
                .catch(() => false);
            if (!validBranch) {
                return 'unavailable';
            }
            await this.ensureTenantContainerReady(baseCwd);
            await this.mutatingGit(baseCwd, ['worktree', 'prune']).catch(() => undefined);
            const localHead = (await this.git(baseCwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`])
                .catch(() => '')).trim();
            const remoteHead = localHead
                ? ''
                : (await this.git(baseCwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${branch}^{commit}`])
                    .catch(() => '')).trim();
            // Without the branch anywhere, the caller's start point (a commit it pinned) recreates it; a start point that is
            // not a commit of this repository, or none at all, leaves nothing to restore from.
            const startPoint = !localHead && !remoteHead ? await this.verifiedStartPoint(baseCwd, input.startPoint) : undefined;
            if (!localHead && !remoteHead && !startPoint) {
                return 'unavailable';
            }
            this.tenantSpawn.provisionTenantDir(baseCwd, path.dirname(worktreePath));
            if (localHead) {
                await this.mutatingGit(baseCwd, ['worktree', 'add', '--', worktreePath, branch]);
            } else if (remoteHead) {
                await this.mutatingGit(baseCwd, ['worktree', 'add', '-b', branch, '--', worktreePath, `refs/remotes/origin/${branch}`]);
            } else {
                await this.mutatingGit(baseCwd, ['worktree', 'add', '-b', branch, '--', worktreePath, startPoint!]);
            }
            if (input.ownerLogin?.trim()) {
                this.worktreeRegistry?.register(input.ownerLogin.trim(), baseCwd, worktreePath);
            }
            return 'restored';
        } catch (error) {
            console.warn(`[qaap-worktree] restore failed for ${input.worktreePath} (${input.branch}): ${this.errorMessage(error)}`);
            return 'unavailable';
        }
    }

    /**
     * The `startPoint` of a restore when it is a commit id of `baseCwd`'s repository, else undefined. The shape is checked
     * before git sees it, and `--end-of-options` keeps a value that starts with `-` out of option parsing.
     */
    protected async verifiedStartPoint(baseCwd: string, startPoint: string | undefined): Promise<string | undefined> {
        if (!startPoint || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(startPoint)) {
            return undefined;
        }
        const sha = (await this.git(baseCwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${startPoint}^{commit}`])
            .catch(() => '')).trim();
        return sha ? startPoint : undefined;
    }

    /**
     * Removes a managed conversation worktree after its linked pull request was merged, ONLY when:
     * 1. the working tree has zero uncommitted changes, AND
     * 2. the worktree's local `HEAD` is confirmed to be at (or an ancestor of) `mergedHeadSha`,
     *    so newer local commits made after the PR's last push are never lost.
     */
    async removeCleanWorktreeAfterMerge(input: {
        readonly worktreePath: string;
        readonly branch: string;
        readonly baseCwd: string;
        /** Commit SHA of the merged PR head; required to verify no unmerged local commits exist. */
        readonly mergedHeadSha?: string;
    }): Promise<'removed' | 'dirty' | 'missing'> {
        try {
            const worktreePath = path.resolve(input.worktreePath ?? '');
            const baseCwd = path.resolve(input.baseCwd ?? '');
            const branch = (input.branch ?? '').trim();
            const mergedHeadSha = (input.mergedHeadSha ?? '').trim();
            if (!branch || !this.isManagedWorktreePath(worktreePath) || worktreePath === baseCwd || !this.isDirectory(baseCwd)) {
                return 'missing';
            }
            if (!this.isDirectory(worktreePath)) {
                await this.ensureTenantContainerReady(baseCwd);
                await this.mutatingGit(baseCwd, ['worktree', 'prune']).catch(() => undefined);
                return 'missing';
            }
            if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(mergedHeadSha)) {
                return 'dirty';
            }
            const status = await this.git(worktreePath, ['status', '--porcelain']);
            if (status.trim().length > 0) {
                return 'dirty';
            }
            const localHead = (await this.git(worktreePath, ['rev-parse', 'HEAD'])).trim();
            if (!localHead) {
                return 'dirty';
            }
            if (localHead.toLowerCase() !== mergedHeadSha.toLowerCase()) {
                const included = await this.git(worktreePath, ['merge-base', '--is-ancestor', localHead, mergedHeadSha])
                    .then(() => true)
                    .catch(() => false);
                if (!included) {
                    return 'dirty';
                }
            }
            await this.ensureTenantContainerReady(baseCwd);
            await this.removeWorktree(baseCwd, worktreePath);
            await this.mutatingGit(baseCwd, ['worktree', 'prune']).catch(() => undefined);
            if (branch.startsWith('qaap/worktree/')) {
                await this.deleteBranch(baseCwd, branch).catch(() => undefined);
            } else {
                // Safe delete (`-d`, never `-D`) for custom branches so unmerged local commits are never lost.
                await this.mutatingGit(baseCwd, ['branch', '-d', '--', branch]).catch(() => undefined);
            }
            return 'removed';
        } catch (error) {
            console.warn(`[qaap-worktree] post-merge cleanup skipped for ${input.worktreePath}: ${this.errorMessage(error)}`);
            return 'dirty';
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

    /** Commits the worktree's changes on its own branch; the branch later lands on the user's branch with its author. */
    protected async commitWorktree(worktreePath: string, message: string, ownerLogin?: string): Promise<void> {
        const status = await this.git(worktreePath, ['status', '--porcelain']);
        if (!status.trim()) {
            return;
        }
        await this.mutatingGit(worktreePath, ['add', '-A']);
        await this.mutatingGit(worktreePath, [
            ...qaapGitCommitIdentityArgs(this.commitIdentity(ownerLogin)),
            'commit', '--no-verify', '-m', message,
        ]);
    }

    /** The user's commit author when set, else Qaap's default identity for these commits. */
    protected commitIdentity(ownerLogin: string | undefined): QaapGitCommitIdentity {
        return resolveQaapGitCommitIdentity(this.gitPreferences?.get(ownerLogin), { name: 'qaap', email: 'qaap@local' });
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
        const neutralEnv = neutral ? QaapNeutralGit.env() : undefined;
        const direct = await this.tenantSpawn.startGitInSandboxDirectly?.(cwd, neutral ? [...QaapNeutralGit.ARGS, ...args] : args,
            neutralEnv && QaapNeutralGit.forwardedEnv(neutralEnv));
        if (direct?.child) {
            const result = await collectQaapShortCommand(direct.child, ['git', ...args].join(' '), { maxBuffer: GIT_MAX_BUFFER });
            if (result.error) {
                throw result.error;
            }
            return result.stdout.toString('utf8');
        }
        const { file, args: argv, env } = direct?.wrapped ? { ...direct.wrapped, env: neutralEnv } : this.neutralInvocation(cwd, args, neutral);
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
