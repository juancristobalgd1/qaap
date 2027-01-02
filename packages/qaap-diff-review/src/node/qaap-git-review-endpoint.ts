// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { type ChildProcess, execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import {
    QAAP_GIT_PUSH_BRANCH_API_PATH,
    QAAP_GIT_REVIEW_API_PATH,
    buildSingleHunkPatch,
    classifyQaapGitPushFailure,
    findGitHunkIndexByChanges,
    parseGitPatchHunks,
    computePrReadiness,
    isBinaryGitPatch,
    parseUnifiedDiff,
    type QaapGitChangedFile,
    type QaapGitChangesResponse,
    type QaapGitIdentity,
    type QaapGitPrReadiness,
    type QaapGitCommitContextResponse,
    type QaapGitCommitWorkflowAction,
    type QaapGitFileDiffResponse,
    type QaapGitBranchesResponse,
    type QaapGitHistoryCommit,
    type QaapGitHistoryResponse,
    type QaapGitPushBranchErrorBody,
    type QaapGitPushBranchErrorCode,
    type QaapGitPushBranchResponse,
    type QaapGitPushDestination,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import {
    QaapTenantProcessExecutor,
    type QaapTenantProcessExecutor as QaapTenantProcessExecutorContract,
} from '@theia/qaap-adapters/lib/common/qaap-tenant-process';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapGithubAuthGuard, type QaapGithubAuthContext } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapHostedGitPush, type QaapHostedGitPushRequest } from '@theia/qaap-shared-core/lib/node/qaap-hosted-git-push';
import { QaapHostedWorktreeRegistry } from '@theia/qaap-shared-core/lib/node/qaap-hosted-worktree-registry';
import { QaapHostedProjectResolver, type QaapHostedProject } from '@theia/qaap-shared-core/lib/node/qaap-hosted-project-resolver';
import { qaapGitReadEnv } from '@theia/qaap-shared-core/lib/node/qaap-child-process-env';
import {
    assertTemporaryIndexFile,
    computeTreeDiff,
    countTextLines,
    QAAP_GIT_TREE_ADD_ALL_TIMEOUT_MS,
    resolveTemporaryIndexDir,
    snapshotWorktreeTree,
    type QaapTreeGitResult,
} from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { sendJsonMaybeCompressed } from '@theia/qaap-shared-core/lib/node/qaap-http-json-response';

interface QaapHostedPushTarget {
    readonly branch: string;
    readonly remote: string;
    readonly setUpstream: boolean;
    readonly request: Omit<QaapHostedGitPushRequest, 'token'>;
    readonly destination: QaapGitPushDestination;
}

/** Diffs can be large; allow up to 16 MB of git output. */
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_OPERATION_TIMEOUT_MS = 120_000;
/** After a timed-out git is killed, how long its pipes may stay open before the caller gives up on them. */
const GIT_KILL_GRACE_MS = 5_000;
/** How long a stopped command may take to end by itself: a sandbox wrapper uses it to end the command inside the container. */
const GIT_TERMINATE_GRACE_MS = 2_000;

/** SIGKILL the process group of a child spawned with `detached: true` (pgid = pid); falls back to the child alone. */
function signalProcessGroup(child: { readonly pid?: number; kill(signal: NodeJS.Signals): boolean }, signal: NodeJS.Signals): void {
    if (child.pid !== undefined && process.platform !== 'win32') {
        try {
            process.kill(-child.pid, signal);
            return;
        } catch {
            // The group is already gone; the child may still be alive on its own.
        }
    }
    child.kill(signal);
}
/** A read of the task's changes may reuse a worktree snapshot taken this recently (the Changes list debounces). */
const TASK_SNAPSHOT_REUSE_MS = 1000;
/**
 * Upper bound of one shared worktree snapshot, for the read that started it and every read that joined it. Each git
 * and helper step is bounded on its own; this also covers a stuck spawn, so a wedged snapshot fails its readers and
 * the next read takes a fresh one instead of every read waiting on it forever.
 */
const TASK_SNAPSHOT_DEADLINE_MS = 150_000;
/** Budget of a non-git helper (`cp`, `rm`) run in the tenant worker around a snapshot. */
const TENANT_HELPER_TIMEOUT_MS = 30_000;
/** A `/changes` read slower than this is logged, so a backend that hangs the Changes view leaves a trace. */
const SLOW_CHANGES_LOG_MS = 10_000;
/** Untracked files are counted this many at a time; each read is a filesystem round trip, and the reads are independent. */
const UNTRACKED_COUNT_CONCURRENCY = 8;
/** git calls a file binary when a NUL byte appears in its first 8000 bytes (the same window xdiff sniffs). */
const BINARY_SNIFF_BYTES = 8000;

/** Reject all readers at the deadline, even when a pending spawn has not returned a child yet. */
export function qaapWithDeadline<T>(work: Promise<T>, timeoutMs: number, message: string, controller?: AbortController): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(message));
            controller?.abort();
        }, timeoutMs);
        work.then(
            value => {
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

/** How many commits of a file's history {@link QaapGitReviewEndpoint.baselineMatchesEarlierHead} compares the baseline with. */
const TASK_BASELINE_HISTORY_COMMITS = 20;

/** A task commit refused because a file had uncommitted changes before the task started and the task changed it too. */
class QaapGitBaselineConflictError extends Error {
    constructor(readonly file: string) {
        super(`"${file}" had uncommitted changes before this task started, and the task changed it too. Commit it manually: a task commit cannot take only the task's part of it.`);
    }
}

/** A push or PR workflow refused because the repository has no usable remote configured yet. */
class QaapGitNoRemoteError extends Error { }
interface QaapTaskSnapshot {
    tree?: string;
    /** When the latest snapshot started (not finished). */
    startedAt: number;
    inflight?: Promise<string>;
}

/** One `git ls-tree` entry. */
interface QaapGitTreeEntry {
    readonly mode: string;
    readonly sha: string;
}

/** One tracked index entry of a path a scoped diff lists (`ls-files -s`): what `update-index --cacheinfo` seeds. */
interface QaapScopedIndexEntry {
    readonly mode: string;
    readonly sha: string;
    readonly path: string;
}

/** What a task commit will write, decided before the branch or the index changes. */
interface QaapTaskCommitPlan {
    readonly newTree: string;
    readonly paths: readonly string[];
    readonly headCommit?: string;
}

/** Git mode of a submodule / nested repository entry. */
const GITLINK_MODE = '160000';
/** `ls-tree` mode of a directory: never an index entry. */
const TREE_MODE = '040000';
/** Git's built-in empty tree: a path absent from both the index and the worktree diffs as a deletion against it. */
const GIT_EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Characters of path arguments per git call. Windows caps a whole command line at 32k characters; Linux and macOS allow more. */
const GIT_PATH_ARGS_BUDGET = 16_000;

const INDEX_RESET_WARNING = 'The commit was made, but the index could not be updated for the task\'s paths. Run "git reset -q -- <paths>" before committing again, or a new commit would revert them.';
/** Keep one expanded file from monopolizing the review response/browser. */
const FILE_DIFF_RESPONSE_LIMIT = 2 * 1024 * 1024;
/** Reuse the authoritative `/changes` status for the immediately-following lazy diff requests. */
const CHANGED_FILES_SNAPSHOT_TTL_MS = 5_000;
const CHANGED_FILES_SNAPSHOT_LIMIT = 32;

interface QaapGitFileDiffState {
    readonly untracked: boolean;
    readonly oldPath?: string;
}

interface QaapGitChangedFilesSnapshot {
    readonly expiresAt: number;
    readonly files: ReadonlyMap<string, QaapGitFileDiffState>;
}

/**
 * Flags for every git invocation whose stdout is parsed as a unified patch. A host-level
 * `diff.external` / `GIT_EXTERNAL_DIFF` / `.gitattributes` diff driver (difftastic, delta, …)
 * replaces or breaks the patch format — and errors out entirely when the tool is missing on the
 * server — while `color.ui=always` injects ANSI codes the parser reads as context lines. Plumbing
 * calls (`--numstat`, `status --porcelain`) ignore external diff drivers, which is how a broken
 * host config makes `/changes` succeed while every `/diff` fails. `--no-textconv` keeps a
 * repository's own `diff.<driver>.textconv` from running a command while a review diff renders.
 */
const PATCH_SAFETY_FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color'] as const;

/** A full SHA-1 commit id, the only accepted form of the `/changes` `baseCommit` parameter. */
const BASE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;

class QaapGitDiffTooLargeError extends Error {
    constructor(readonly size: number) {
        super(`Text diff is too large to display (${size} bytes; limit ${FILE_DIFF_RESPONSE_LIMIT} bytes). Open the file in the editor.`);
    }
}

/** Max characters of combined diff returned by `commit-context` (roughly 6k tokens for the LLM prompt). */
const COMMIT_CONTEXT_DIFF_LIMIT = 24_000;

/**
 * Exposes read-only `git` working-tree information for the mobile diff-review surface.
 * The agent (or the user) writes to the workspace on disk; this endpoint reports what changed.
 */

/** Shown when a conversation's task worktree no longer exists. */
export const QAAP_GIT_REVIEW_WORKSPACE_GONE_MESSAGE =
    'The workspace of this conversation no longer exists: its task worktree was removed (merged, discarded or cleaned up).';

/** `{root}/qaap-worktrees/{tenant}/{slug}…`: a Qaap task worktree path (see qaap-project-removal-identity.ts). */
/** Errno codes of a child process that could not be created or could not get resources: retry, nothing is wrong with the repo. */
const QAAP_TRANSIENT_SPAWN_CODES = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'ETIMEDOUT']);

/**
 * True when a git invocation failed for lack of resources or time rather than because of the repository: a spawn
 * errno (`EAGAIN` when the tenant's pids cgroup is full, `ENOMEM`, `EMFILE`/`ENFILE`), the same reported by a wrapper
 * (`setpriv: … Resource temporarily unavailable`), a timeout, or a kill.
 */
export function isQaapTransientGitFailure(code: unknown, text: string, killed: boolean = false): boolean {
    if (typeof code === 'string' && QAAP_TRANSIENT_SPAWN_CODES.has(code)) {
        return true;
    }
    return killed
        || /\b(?:EAGAIN|ENOMEM|EMFILE|ENFILE)\b|resource temporarily unavailable|cannot allocate memory|too many open files|timed out/i.test(text);
}

export function isQaapTaskWorktreePath(fsPath: string): boolean {
    return fsPath.replace(/\\/g, '/').split('/').includes('qaap-worktrees');
}

@injectable()
export class QaapGitReviewEndpoint implements BackendApplicationContribution {
    /** Task worktree snapshots per repository root (see `snapshotTaskTree`). */
    protected readonly taskSnapshots = new Map<string, QaapTaskSnapshot>();
    /** See {@link TASK_SNAPSHOT_DEADLINE_MS}; a field so a spec can shorten it. */
    protected taskSnapshotDeadlineMs = TASK_SNAPSHOT_DEADLINE_MS;
    /** See {@link TENANT_HELPER_TIMEOUT_MS}; a field so a spec can shorten it. */
    protected tenantHelperTimeoutMs = TENANT_HELPER_TIMEOUT_MS;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    /** Bound by qaap-cloud-workspace; optional so the mobile shell remains usable in local Theia. */
    @inject(QaapTenantProcessExecutor) @optional()
    protected readonly tenantProcess: QaapTenantProcessExecutorContract | undefined;

    @inject(QaapHostedGitPush) @optional()
    protected readonly hostedPush: QaapHostedGitPush | undefined;

    /** Without it a worktree has no recorded project, so hosted push from a worktree is refused. */
    @inject(QaapHostedWorktreeRegistry) @optional()
    protected readonly worktreeRegistry: QaapHostedWorktreeRegistry | undefined;

    /** Shared with the task pull request service; constructed locally when the module is not bound (tests). */
    @inject(QaapHostedProjectResolver) @optional()
    protected readonly hostedProjectResolver: QaapHostedProjectResolver | undefined;

    protected readonly changedFilesSnapshots = new Map<string, QaapGitChangedFilesSnapshot>();

    /** The running `/changes` read of a repository and base commit, and the one waiting for it (see {@link readChangesOnce}). */
    protected readonly inflightChangesReads = new Map<string, { readonly current: Promise<QaapGitChangesResponse>; next?: Promise<QaapGitChangesResponse> }>();

    configure(app: Application): void {
        app.get(`${QAAP_GIT_REVIEW_API_PATH}/changes`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleChanges(req, res)));
        app.get(`${QAAP_GIT_REVIEW_API_PATH}/diff`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleDiff(req, res)));
        app.get(`${QAAP_GIT_REVIEW_API_PATH}/history`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleHistory(req, res)));
        app.get(`${QAAP_GIT_REVIEW_API_PATH}/branches`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleBranches(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/checkout`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleCheckout(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/delete-branch`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleDeleteBranch(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/stage`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleStage(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/stage-hunk`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleStageHunk(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/discard-hunk`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleDiscardHunk(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/discard`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleDiscard(req, res)));
        app.post(`${QAAP_GIT_REVIEW_API_PATH}/commit-workflow`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleCommitWorkflow(req, res)));
        app.post(QAAP_GIT_PUSH_BRANCH_API_PATH, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handlePushBranch(req, res)));
        app.get(`${QAAP_GIT_REVIEW_API_PATH}/commit-context`, QaapAsyncRoute.wrap('qaap-git-review', (req, res) => this.handleCommitContext(req, res)));
    }

    /** Changed files plus a truncated combined diff — input for AI commit-message generation. */
    protected async handleCommitContext(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepository(req, res);
        if (!root) {
            return;
        }
        try {
            const [files, branch, diff] = await Promise.all([
                this.collectChangedFiles(root),
                this.readCurrentBranch(root),
                this.collectCommitDiff(root),
            ]);
            const truncated = diff.length > COMMIT_CONTEXT_DIFF_LIMIT;
            res.json({
                root,
                branch,
                files,
                diff: truncated ? diff.slice(0, COMMIT_CONTEXT_DIFF_LIMIT) : diff,
                truncated,
            } satisfies QaapGitCommitContextResponse);
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    /** Combined staged + unstaged diff against HEAD (falls back when the repo has no commits yet). */
    protected async collectCommitDiff(root: string): Promise<string> {
        try {
            return await this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, 'HEAD']);
        } catch {
            const [staged, unstaged] = await Promise.all([
                this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, '--cached']).catch(() => ''),
                this.git(root, ['diff', ...PATCH_SAFETY_FLAGS]).catch(() => ''),
            ]);
            return `${staged}\n${unstaged}`.trim();
        }
    }

    protected async handleChanges(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepository(req, res);
        if (!root) {
            return;
        }
        const baseCommit = await this.parseBaseCommit(root, req.query.baseCommit, res);
        if (baseCommit === null) {
            return;
        }
        const startedAt = Date.now();
        const scope = baseCommit ? 'task' : 'repository';
        try {
            sendJsonMaybeCompressed(req, res, await this.readChangesOnce(root, baseCommit));
        } catch (error) {
            const message = this.errorMessage(error);
            console.warn(`[qaap-git-review] ${scope} changes read failed after ${Date.now() - startedAt} ms, root=${root}: ${message}`);
            res.status(500).json({ error: message });
        }
    }

    /**
     * At most one `/changes` run per repository and base commit at a time, plus one that waits for it. The Changes list
     * refreshes on several triggers at once, and each identical read would otherwise start the same git processes. A request
     * that arrives during a run never gets that run's answer: it may have started before a stage or a discard the caller just
     * made. All such requests share the next run instead.
     */
    protected readChangesOnce(root: string, baseCommit: string | undefined): Promise<QaapGitChangesResponse> {
        const key = `${root}\0${baseCommit ?? ''}`;
        const reads = this.inflightChangesReads.get(key);
        if (reads) {
            return reads.next ??= reads.current.then(() => undefined, () => undefined).then(() => this.startChangesRead(key, root, baseCommit));
        }
        return this.startChangesRead(key, root, baseCommit);
    }

    protected startChangesRead(key: string, root: string, baseCommit: string | undefined): Promise<QaapGitChangesResponse> {
        const current = this.collectChanges(root, baseCommit);
        const reads: { current: Promise<QaapGitChangesResponse>; next?: Promise<QaapGitChangesResponse> } = { current };
        this.inflightChangesReads.set(key, reads);
        const settle = (): void => {
            if (this.inflightChangesReads.get(key) === reads && !reads.next) {
                this.inflightChangesReads.delete(key);
            }
        };
        current.then(settle, settle);
        return current;
    }

    protected async collectChanges(root: string, baseCommit: string | undefined): Promise<QaapGitChangesResponse> {
        const startedAt = Date.now();
        const scope = baseCommit ? 'task' : 'repository';
        // The branch is read once and shared with the pull-request readiness, which needs it too.
        const branch = this.readCurrentBranch(root);
        const [files, currentBranch, prReadiness, gitIdentity] = await Promise.all([
            baseCommit ? this.collectChangedFilesSinceBaseline(root, baseCommit, true) : this.collectChangedFiles(root),
            branch,
            branch.then(known => this.readPrReadiness(root, known)),
            this.readGitIdentity(root),
        ]);
        this.rememberChangedFilesSnapshot(root, files);
        const elapsed = Date.now() - startedAt;
        if (elapsed >= SLOW_CHANGES_LOG_MS) {
            console.warn(`[qaap-git-review] slow ${scope} changes read: ${elapsed} ms, ${files.length} files, root=${root}`);
        }
        return { root, branch: currentBranch, files, prReadiness, gitIdentity };
    }

    /**
     * Resolves whether the current branch has committed work worth opening a PR for. Pass the branch when the caller
     * has already read it; without it (or on a detached HEAD) it is read here.
     */
    protected async readPrReadiness(root: string, knownBranch?: string): Promise<QaapGitPrReadiness | undefined> {
        try {
            const currentBranch = knownBranch ?? await this.readCurrentBranch(root);
            const defaultBranch = await this.readDefaultBranch(root);
            if (!currentBranch || !defaultBranch || currentBranch === defaultBranch) {
                return computePrReadiness(currentBranch, defaultBranch, 0);
            }
            const [aheadCount, unpushedCount] = await Promise.all([this.countCommitsAhead(root, defaultBranch), this.countUnpushedCommits(root, currentBranch)]);
            return {
                ...computePrReadiness(currentBranch, defaultBranch, aheadCount),
                ...(unpushedCount !== undefined ? { pushed: { branch: currentBranch, unpushedCount } } : {}),
            };
        } catch {
            return undefined;
        }
    }

    /** Best-effort default branch: origin/HEAD symref, else a local main/master, else undefined. */
    protected async readDefaultBranch(root: string): Promise<string | undefined> {
        try {
            const symref = (await this.git(root, ['rev-parse', '--abbrev-ref', 'origin/HEAD'])).trim();
            if (symref && symref !== 'origin/HEAD') {
                return symref.replace(/^origin\//, '');
            }
        } catch {
            // No remote HEAD; fall through to local defaults.
        }
        for (const candidate of ['main', 'master']) {
            try {
                await this.git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`]);
                return candidate;
            } catch {
                // Not present; try the next.
            }
        }
        return undefined;
    }

    /**
     * The new branch a commit goes to when the checkout is on the default branch of a repository that has a remote: work
     * for others to review never lands on it directly. `undefined` keeps the current branch (a local project included).
     */
    protected async branchOffDefault(root: string, wanted: string | undefined): Promise<string | undefined> {
        if (!wanted || !(await this.git(root, ['remote']).catch(() => '')).trim()) {
            return undefined;
        }
        const [current, defaultBranch] = await Promise.all([this.readCurrentBranch(root), this.readDefaultBranch(root)]);
        if (!current || current !== defaultBranch) {
            return undefined;
        }
        const taken = new Set((await this.git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])).split(/\r?\n/)
            .map(ref => ref.trim().replace(/^origin\//, '')));
        let name = wanted;
        for (let suffix = 2; taken.has(name); suffix++) {
            name = `${wanted}-${suffix}`;
        }
        return name;
    }

    /** Commits not on `origin/<branch>`, which every push from Qaap updates; `undefined` for a branch that was never pushed. */
    protected async countUnpushedCommits(root: string, branch: string): Promise<number | undefined> {
        try {
            const count = Number.parseInt((await this.git(root, ['rev-list', '--count', `refs/remotes/origin/${branch}..HEAD`])).trim(), 10);
            return Number.isFinite(count) ? count : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Count of commits on HEAD not reachable from the default branch. `origin/<default>` comes first: a local
     * default branch that lags behind it would otherwise make a fresh branch look like it has its own commits.
     */
    protected async countCommitsAhead(root: string, defaultBranch: string): Promise<number> {
        for (const base of [`refs/remotes/origin/${defaultBranch}`, `refs/heads/${defaultBranch}`]) {
            try {
                const out = (await this.git(root, ['rev-list', '--count', `${base}..HEAD`])).trim();
                const count = Number.parseInt(out, 10);
                if (Number.isFinite(count)) {
                    return count;
                }
            } catch {
                // Base ref not found; try the next form.
            }
        }
        return 0;
    }

    protected async handleStage(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const files = this.parseRequestFiles(req.body);
        if (!files || await this.hasUnrequestedSymlinkParent(root, files)) {
            res.status(400).json({ error: 'Missing or invalid "file" or "files" in request body.' });
            return;
        }
        if (files.length === 0) {
            res.json({ ok: true });
            return;
        }
        try {
            await this.stageFiles(root, files);
            res.json({ ok: true });
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    protected async stageFile(root: string, file: string): Promise<void> {
        await this.stageFiles(root, [file]);
    }

    protected async stageFiles(root: string, files: readonly string[]): Promise<void> {
        if (files.length === 0) {
            return;
        }
        if (files.length > 1 && (await this.symlinkParents(root, files)).length > 0) {
            // Git adds none of a run that holds a path below a symbolic link the run also adds: one path at a time, in
            // order, stopping at the first failure, is what the per-file requests staged.
            for (const file of files) {
                await this.stageFiles(root, [file]);
            }
            return;
        }
        let statusMap: Map<string, { readonly indexStatus: string; readonly worktreeStatus: string; readonly oldPath?: string }> | undefined;
        try {
            for (const chunk of this.chunkByArgumentLength(files, file => file.length)) {
                try {
                    await this.git(root, ['--literal-pathspecs', 'add', '--', ...chunk]);
                } catch (error) {
                    if (!/did not match any files/i.test(this.errorMessage(error))) {
                        throw error;
                    }
                    // Already-staged deletions (`D `) are absent from both the index and the worktree, so `git add`
                    // reports no match even though the deletion is already staged. Skip only those and retry the rest.
                    statusMap ??= this.parseFileStatuses(await this.git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
                    const remaining = chunk.filter(candidate => {
                        const status = statusMap!.get(candidate);
                        return !(status?.indexStatus === 'D' && status.worktreeStatus === ' ');
                    });
                    if (remaining.length === chunk.length) {
                        throw error;
                    }
                    if (remaining.length > 0) {
                        await this.git(root, ['--literal-pathspecs', 'add', '--', ...remaining]);
                    }
                }
            }
        } finally {
            this.changedFilesSnapshots.delete(root);
            this.invalidateTaskSnapshot(root);
        }
    }

    protected async handleDiscard(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const files = this.parseRequestFiles(req.body);
        if (!files || await this.hasUnrequestedSymlinkParent(root, files)) {
            res.status(400).json({ error: 'Missing or invalid "file" or "files" in request body.' });
            return;
        }
        const baseCommit = await this.parseBaseCommit(root, req.body?.baseCommit, res);
        if (baseCommit === null) {
            return;
        }
        if (files.length === 0) {
            res.json({ ok: true });
            return;
        }
        try {
            await this.discardFiles(root, files, baseCommit);
            res.json({ ok: true });
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    /**
     * Discards one file's changes. Without a baseline it restores HEAD (and removes untracked files). With
     * a task `baseCommit` it restores the file to its baseline content, so pre-task dirt is kept exactly as
     * it was, and removes only files the task created (not present in the baseline).
     */
    protected async discardFile(root: string, file: string, baseCommit?: string): Promise<void> {
        await this.discardFiles(root, [file], baseCommit);
    }

    /**
     * Discards one or more files in batched git operations. Without a baseline it reads status once and
     * restores tracked files to HEAD while unstaging/removing staged additions and untracked files. With a
     * task `baseCommit` it takes one worktree snapshot and restores every file against that baseline.
     */
    protected async discardFiles(root: string, files: readonly string[], baseCommit?: string): Promise<void> {
        if (files.length === 0) {
            return;
        }
        if (files.length > 1 && (await this.symlinkParents(root, files)).length > 0) {
            // A path below a symbolic link the request also discards: one at a time, in order, as the per-file requests did.
            for (const file of files) {
                await this.discardFiles(root, [file], baseCommit);
            }
            return;
        }
        if (baseCommit) {
            await this.discardFilesToBaseline(root, files, baseCommit);
            return;
        }
        const statusMap = files.length === 1
            ? await this.readSingleFileStatusMap(root, files[0])
            : this.parseFileStatuses(await this.git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
        const headCommit = await this.readHeadCommit(root);
        const pathStatuses: Array<{ readonly file: string; readonly status: { readonly indexStatus: string; readonly worktreeStatus: string; readonly oldPath?: string } }> = [];
        // A path missing from the status of the whole tree is clean, except the old side of a rename: that one the
        // per-file request read on its own (a path-limited status does not pair it), so it is read here as well.
        const renamedSides = new Set([...statusMap.values()].flatMap(status => status.oldPath ? [status.oldPath] : []));
        for (const file of files) {
            const status = statusMap.get(file) ?? (renamedSides.has(file) ? await this.readFileStatus(root, file) : undefined);
            if (status) {
                pathStatuses.push({ file, status });
            }
        }
        const isStagedAddition = (status: { readonly indexStatus: string; readonly worktreeStatus: string }): boolean =>
            status.indexStatus === 'A' && status.worktreeStatus !== 'A' && status.worktreeStatus !== 'U';
        // An addition whose path is a directory in HEAD is restored from HEAD like any tracked path; only a path HEAD
        // does not hold is unstaged and removed.
        const addedInHead = headCommit && pathStatuses.some(({ status }) => isStagedAddition(status))
            ? await this.lsTreeEntries(root, headCommit, pathStatuses.filter(({ status }) => isStagedAddition(status)).map(({ file }) => file))
            : new Map<string, QaapGitTreeEntry>();
        const untracked: string[] = [];
        const stagedAdditions: string[] = [];
        const trackedGroups: string[][] = [];
        for (const { file, status } of pathStatuses) {
            if (status.indexStatus === '?') {
                untracked.push(file);
            } else if (isStagedAddition(status) && !addedInHead.has(file)) {
                stagedAdditions.push(file);
            } else {
                trackedGroups.push(status.oldPath ? [file, status.oldPath] : [file]);
            }
        }
        if (untracked.length === 0 && stagedAdditions.length === 0 && trackedGroups.length === 0) {
            return;
        }
        try {
            // Unstage newly-added files first so they become untracked, then clean untracked/new paths
            // before restoring tracked paths (handles file<->directory replacements cleanly).
            for (const chunk of this.chunkByArgumentLength(stagedAdditions, candidate => candidate.length)) {
                await this.git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '--quiet', '--', ...chunk]);
            }
            await this.removeUntrackedPaths(root, [...untracked, ...stagedAdditions]);
            for (const chunk of this.chunkByArgumentLength(trackedGroups, group => group.reduce((sum, candidate) => sum + candidate.length + 1, 0))) {
                const paths = chunk.flat();
                try {
                    await this.git(root, ['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths]);
                } catch (error) {
                    if (headCommit) {
                        throw error;
                    }
                    // Unborn repository: staged entries have no HEAD version to restore.
                    await this.git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '--quiet', '--', ...paths]);
                    await this.removeUntrackedPaths(root, paths);
                }
            }
        } finally {
            this.changedFilesSnapshots.delete(root);
            this.invalidateTaskSnapshot(root);
        }
    }

    protected async discardFileToBaseline(root: string, file: string, baseCommit: string): Promise<void> {
        await this.discardFilesToBaseline(root, [file], baseCommit);
    }

    protected async discardFilesToBaseline(root: string, files: readonly string[], baseCommit: string): Promise<void> {
        if (files.length === 0) {
            return;
        }
        // The task's own diff decides what to discard, so a change already committed by the agent still counts.
        const tree = await this.snapshotTaskTree(root, false);
        const changed = await this.diffTaskTree(root, baseCommit, tree);
        const changedByPath = new Map<string, QaapGitChangedFile>();
        for (const entry of changed) {
            changedByPath.set(entry.path, entry);
            if (entry.oldPath) {
                changedByPath.set(entry.oldPath, entry);
            }
        }
        const candidateSet = new Set<string>();
        for (const file of files) {
            const entry = changedByPath.get(file);
            if (!entry) {
                throw new Error(files.length === 1
                    ? 'This file has no changes since the task started.'
                    : `"${file}" has no changes since the task started.`);
            }
            candidateSet.add(entry.path);
            if (entry.oldPath) {
                candidateSet.add(entry.oldPath);
            }
        }
        const candidatePaths = [...candidateSet];
        // Check every candidate for gitlinks and baseline presence before mutating anything.
        const [baselineEntries, currentEntries] = await Promise.all([
            this.lsTreeEntries(root, baseCommit, candidatePaths),
            this.lsTreeEntries(root, tree, candidatePaths),
        ]);
        for (const candidate of candidatePaths) {
            // A nested repository is a gitlink: removing it recursively would delete another repository.
            if (baselineEntries.get(candidate)?.mode === GITLINK_MODE || currentEntries.get(candidate)?.mode === GITLINK_MODE) {
                throw new Error(`"${candidate}" is a nested repository; discard its changes inside it.`);
            }
        }
        const toRestoreTrees: string[] = [];
        const toRestoreFiles: string[] = [];
        const toRemove: string[] = [];
        for (const candidate of candidatePaths) {
            const baseline = baselineEntries.get(candidate);
            if (baseline) {
                if (baseline.mode === TREE_MODE) {
                    toRestoreTrees.push(candidate);
                } else {
                    toRestoreFiles.push(candidate);
                }
            } else {
                toRemove.push(candidate);
            }
        }
        const toRestore = [...toRestoreTrees, ...toRestoreFiles];
        try {
            // Remove task-created files first so restoring baseline files can reclaim paths that became directories.
            for (const chunk of this.chunkByArgumentLength(toRemove, candidate => candidate.length)) {
                await this.git(root, ['--literal-pathspecs', 'rm', '--cached', '-f', '--ignore-unmatch', '--quiet', '--', ...chunk]);
            }
            await this.removeUntrackedPaths(root, toRemove);
            // Worktree only: the index is left as the user had it.
            for (const chunk of this.chunkByArgumentLength(toRestore, candidate => candidate.length)) {
                await this.git(root, ['--literal-pathspecs', 'restore', `--source=${baseCommit}`, '--worktree', '--', ...chunk]);
            }
        } finally {
            this.changedFilesSnapshots.delete(root);
            this.invalidateTaskSnapshot(root);
        }
    }

    protected async handleCommitWorkflow(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const action = req.body?.action as QaapGitCommitWorkflowAction | undefined;
        const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
        const requestedBranch = this.sanitizeBranchName(req.body?.branchName);
        if (!action || !this.isCommitWorkflowAction(action)) {
            res.status(400).json({ error: 'Missing or invalid "action" in request body.' });
            return;
        }
        if (!message) {
            res.status(400).json({ error: 'Missing or invalid "message" in request body.' });
            return;
        }
        if (this.requiresNewBranch(action) && !requestedBranch) {
            res.status(400).json({ error: 'Missing or invalid "branchName" for this action.' });
            return;
        }
        const baseCommit = await this.parseBaseCommit(root, req.body?.baseCommit, res);
        if (baseCommit === null) {
            return;
        }
        try {
            // Check remote availability before mutating branches or commits so a local-only repo
            // fails cleanly with a clear message instead of leaving a commit and raw git stderr.
            if (this.shouldPush(action)) {
                await this.resolvePushRemote(root, action);
            }
            // A task commit is checked before the branch is created, so a refusal (409) leaves nothing behind.
            const plan = baseCommit ? await this.planTaskCommit(root, baseCommit) : undefined;
            await this.ensureGitIdentity(root);
            const branchName = requestedBranch ?? await this.branchOffDefault(root, this.sanitizeBranchName(req.body?.branchOffDefault));
            if (branchName) {
                await this.git(root, ['checkout', '-b', branchName]);
            }
            let indexWarning: string | undefined;
            let nextBaseCommit: string | undefined;
            if (plan && baseCommit) {
                // Only the task's changes go in; pre-task dirt and what the user already staged stay out.
                indexWarning = await this.writeTaskCommit(root, message, plan);
                nextBaseCommit = await this.advanceTaskBaseline(root, baseCommit, plan);
            } else {
                await this.git(root, ['add', '-A']);
                await this.git(root, ['commit', '-m', message]);
                // A confirmed whole-tree retry includes the pre-task edits too. Later review/discard must
                // start at the actual commit, not the snapshot taken before the task.
                nextBaseCommit = await this.readHeadCommit(root);
            }
            const stat = await this.readLastCommitStat(root);
            const commitHash = (await this.git(root, ['rev-parse', '--short', 'HEAD']).catch(() => '')).trim() || undefined;
            const commitMessage = message.split(/\r?\n/, 1)[0]?.trim() || undefined;
            const pushedTo = this.shouldPush(action) ? await this.pushCurrentBranch(root, this.auth.authenticate(req), action) : undefined;
            res.json({
                ok: true,
                action,
                branch: branchName ?? await this.readCurrentBranch(root),
                stat,
                ...(commitHash ? { commitHash } : {}),
                ...(commitMessage ? { commitMessage } : {}),
                ...(pushedTo ? { pushedTo } : {}),
                ...(indexWarning ? { warning: indexWarning } : {}),
                ...(nextBaseCommit ? { baseCommit: nextBaseCommit } : {}),
            });
        } catch (error) {
            const status = error instanceof QaapGitBaselineConflictError
                ? 409
                : error instanceof QaapGitNoRemoteError
                    ? 422
                    : 500;
            res.status(status).json({ error: this.errorMessage(error) });
        }
    }

    /**
     * Pushes the current branch of `root` with upstream set (Move to cloud of a branch GitHub does not have yet), through
     * {@link pushCurrentBranch}: the same push as "Commit & Push", never forced, nothing committed. A detached HEAD is
     * refused. Failures carry a {@link QaapGitPushBranchErrorCode} so the client can say what to do next.
     */
    protected async handlePushBranch(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const branch = await this.readCurrentBranch(root);
        if (!branch) {
            const body: QaapGitPushBranchErrorBody = { code: 'detached', error: 'This checkout is not on a branch (detached HEAD). Check out a branch, then push it.' };
            res.status(409).json(body);
            return;
        }
        try {
            const pushedTo = await this.pushCurrentBranch(root, this.auth.authenticate(req), 'commit-push');
            const payload: QaapGitPushBranchResponse = { ok: true, branch, ...(pushedTo ? { pushedTo } : {}) };
            res.json(payload);
        } catch (error) {
            const stderr = error && typeof error === 'object' && typeof (error as { stderr?: unknown }).stderr === 'string'
                ? (error as { stderr: string }).stderr
                : '';
            const code: QaapGitPushBranchErrorCode = error instanceof QaapGitNoRemoteError
                ? 'no-remote'
                : classifyQaapGitPushFailure(`${stderr}\n${error instanceof Error ? error.message : ''}`);
            const body: QaapGitPushBranchErrorBody = { code, error: this.errorMessage(error) };
            res.status(code === 'no-remote' ? 422 : code === 'failed' ? 500 : 409).json(body);
        }
    }

    protected isCommitWorkflowAction(value: string): value is QaapGitCommitWorkflowAction {
        return value === 'create-branch-commit'
            || value === 'create-branch-commit-push'
            || value === 'commit-push'
            || value === 'commit'
            || value === 'commit-create-pr';
    }

    protected requiresNewBranch(action: QaapGitCommitWorkflowAction): boolean {
        return action === 'create-branch-commit' || action === 'create-branch-commit-push';
    }

    protected shouldPush(action: QaapGitCommitWorkflowAction): boolean {
        return action === 'create-branch-commit-push'
            || action === 'commit-push'
            || action === 'commit-create-pr';
    }

    /**
     * Resolves which remote a push workflow should target (`undefined` when the current branch
     * already tracks an upstream), or throws {@link QaapGitNoRemoteError} with an actionable message
     * so callers never surface raw `fatal: 'origin' does not appear to be a git repository`.
     */
    protected async resolvePushRemote(root: string, action: QaapGitCommitWorkflowAction = 'commit-push'): Promise<string | undefined> {
        try {
            const upstream = (await this.git(root, ['rev-parse', '--abbrev-ref', '@{u}'])).trim();
            if (upstream) {
                return undefined;
            }
        } catch {
            // No upstream yet — inspect configured remotes below.
        }
        const remotes = (await this.git(root, ['remote']))
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);
        if (remotes.length === 0) {
            throw new QaapGitNoRemoteError(
                action === 'commit-create-pr'
                    ? 'This project is not connected to a GitHub remote yet. Connect or publish it to GitHub (add an "origin" remote) before creating a pull request.'
                    : 'This repository has no git remote configured yet. Add an "origin" remote before pushing.',
            );
        }
        if (remotes.includes('origin')) {
            return 'origin';
        }
        if (remotes.length === 1) {
            return remotes[0];
        }
        throw new QaapGitNoRemoteError(
            `No upstream or "origin" remote is configured for this branch (available remotes: ${remotes.join(', ')}). Set an upstream remote before pushing.`,
        );
    }

    /** Pushes the current branch; returns where a hosted push went so the client can show it. */
    protected async pushCurrentBranch(
        root: string,
        auth?: QaapGithubAuthContext,
        action: QaapGitCommitWorkflowAction = 'commit-push',
    ): Promise<QaapGitPushDestination | undefined> {
        // Hosted: the GitHub token stays in this backend (QaapHostedGitPush); agents never see it.
        if (auth?.kind === 'authenticated' && auth.session.user.provider === 'github' && auth.session.accessToken
            && this.hostedPush && isQaapHostedEnvironment()) {
            const target = await this.resolveHostedPushTarget(root, auth);
            if (target) {
                await this.hostedPush.push({ ...target.request, token: auth.session.accessToken });
                await this.recordHostedPush(root, target);
                return target.destination;
            }
        }
        const fallbackRemote = await this.resolvePushRemote(root, action);
        if (!fallbackRemote) {
            await this.git(root, ['push']);
        } else {
            const branch = (await this.git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
            await this.git(root, ['push', '-u', fallbackRemote, branch]);
        }
        return undefined;
    }

    /**
     * Where a hosted push of the current branch goes, read with the usual agent-uid git (no token).
     * `undefined` (plain push, as before) for a detached HEAD or a remote that is not GitHub.
     *
     * Agents write `.git/config`, the `.git` file of a worktree and every directory under the user's
     * repos tree, so none of them may choose where the user's token pushes. The destination comes from
     * backend-held state only: the request root itself when it is the canonical clone
     * `{reposRoot}/users/{login}/{owner}/{repo}` (lexically), or the project the backend recorded when it
     * created the worktree ({@link QaapHostedWorktreeRegistry}). The git dir is then verified to be that
     * project's own `.git` ({@link resolveHostedProject}). The ref is the current local branch; a GitHub
     * push remote naming any other repository is refused, and `branch.*.merge` is ignored.
     */
    protected async resolveHostedPushTarget(root: string, auth: QaapGithubAuthContext): Promise<QaapHostedPushTarget | undefined> {
        const branch = await this.readCurrentBranch(root);
        if (!branch || !this.hostedPush) {
            return undefined;
        }
        const configuredRemote = await this.readGitConfig(root, `branch.${branch}.remote`);
        const configuredMerge = await this.readGitConfig(root, `branch.${branch}.merge`);
        const remote = configuredRemote ?? 'origin';
        if (!/^[\w.-]+$/.test(remote) || remote.startsWith('.')) {
            return undefined;
        }
        const remoteUrl = this.hostedPush.toGithubHttpsUrl(await this.git(root, ['remote', 'get-url', '--push', remote]));
        if (!remoteUrl) {
            return undefined;
        }
        const ref = `refs/heads/${branch}`;
        const sha = (await this.git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
        const project = await this.resolveHostedProject(auth, root);
        if (!project) {
            throw new Error('Hosted push only goes to the project\'s own GitHub repository, and this checkout is not a project clone.');
        }
        const url = `https://github.com/${project.owner}/${project.repo}.git`;
        if (remoteUrl.toLowerCase() !== url.toLowerCase()) {
            throw new Error(`The push remote "${remote}" points to ${remoteUrl}, not to this project's repository ${url}. Hosted push only goes to the project's own repository.`);
        }
        return {
            branch,
            remote,
            setUpstream: !configuredRemote || configuredMerge !== ref,
            request: { objectsDirectory: project.objectsDirectory, url, sha, ref },
            destination: { repository: `${project.owner}/${project.repo}`, branch, url },
        };
    }

    /**
     * The project a hosted push from `root` belongs to, and its real objects directory, or `undefined`
     * (fail closed). See {@link QaapHostedProjectResolver} for the checks.
     */
    protected async resolveHostedProject(auth: QaapGithubAuthContext, root: string): Promise<QaapHostedProject | undefined> {
        const login = this.auth.resolveUserLogin(auth);
        const userRoot = this.auth.userWorkspaceRoot(auth);
        if (!login || !userRoot) {
            return undefined;
        }
        const resolver = this.hostedProjectResolver ?? new QaapHostedProjectResolver();
        return resolver.resolve(login, root, (cwd, args) => this.git(cwd, args), {
            userRoot,
            repositoryPath: (owner, repo) => this.auth.repositoryWorkspacePath(auth, owner, repo),
            lookupWorktree: (worktreeLogin, checkout) => this.worktreeRegistry?.lookup(worktreeLogin, checkout),
        });
    }

    /** What `git push -u` records locally: the remote-tracking ref and, the first time, the upstream. */
    protected async recordHostedPush(root: string, target: QaapHostedPushTarget): Promise<void> {
        const remoteBranch = target.request.ref.slice('refs/heads/'.length);
        await this.git(root, ['update-ref', `refs/remotes/${target.remote}/${remoteBranch}`, target.request.sha]);
        if (target.setUpstream) {
            await this.git(root, ['config', `branch.${target.branch}.remote`, target.remote]);
            await this.git(root, ['config', `branch.${target.branch}.merge`, target.request.ref]);
        }
    }

    protected async readGitConfig(root: string, key: string): Promise<string | undefined> {
        try {
            return (await this.git(root, ['config', '--get', key])).trim() || undefined;
        } catch {
            return undefined;
        }
    }

    /** Read the local repository author identity without inheriting a host-global Git config. */
    protected async readGitIdentity(root: string): Promise<QaapGitIdentity> {
        // One `git config` run for both keys. `--null` output is "key\nvalue\0" per entry; a repeated key keeps its last
        // value, as `config --get` reports it. No match exits 1 and reads as no identity.
        const output = await this.git(root, ['config', '--local', '--null', '--get-regexp', '^user\\.(name|email)$']).catch(() => '');
        const values = new Map<string, string>();
        for (const entry of output.split('\0')) {
            const newline = entry.indexOf('\n');
            if (newline > 0) {
                values.set(entry.slice(0, newline), entry.slice(newline + 1).trim());
            }
        }
        const name = values.get('user.name') || undefined;
        const email = values.get('user.email') || undefined;
        return { configured: !!name && !!email, ...(name ? { name } : {}), ...(email ? { email } : {}) };
    }

    /** Configure safe local defaults only when the repository has no author identity yet. */
    protected async ensureGitIdentity(root: string): Promise<QaapGitIdentity> {
        const current = await this.readGitIdentity(root);
        const name = current.name || process.env.QAAP_GIT_USER_NAME?.trim() || 'Qaap';
        const email = current.email || process.env.QAAP_GIT_USER_EMAIL?.trim() || 'qaap@local';
        if (!current.name) {
            await this.git(root, ['config', '--local', 'user.name', name]);
        }
        if (!current.email) {
            await this.git(root, ['config', '--local', 'user.email', email]);
        }
        return { configured: true, name, email };
    }

    protected sanitizeBranchName(value: unknown): string | undefined {
        if (typeof value !== 'string') {
            return undefined;
        }
        const trimmed = value.trim();
        if (!trimmed || trimmed.includes('..') || /[\s~^:?*[\]\\]/.test(trimmed)) {
            return undefined;
        }
        return trimmed;
    }

    protected async resolveRepositoryBody(req: Request, res: Response): Promise<string | undefined> {
        const raw = typeof req.body?.root === 'string' ? req.body.root : '';
        return this.resolveRepositoryRoot(raw, req, res);
    }

    /** Validate the client-supplied repository root and confirm it is a git work tree. */
    protected async resolveRepository(req: Request, res: Response): Promise<string | undefined> {
        const raw = typeof req.query.root === 'string' ? req.query.root : '';
        return this.resolveRepositoryRoot(raw, req, res);
    }

    protected async resolveRepositoryRoot(raw: string, req: Request, res: Response): Promise<string | undefined> {
        const root = raw ? path.resolve(raw) : '';
        if (root && path.isAbsolute(root) && !this.isExistingDirectory(root) && isQaapTaskWorktreePath(root)) {
            // A conversation that ran in a task worktree since removed (merged, discarded or garbage-collected): say
            // so instead of "invalid root". Limited to Qaap's own worktree folders so it reveals nothing elsewhere.
            res.status(410).json({ error: QAAP_GIT_REVIEW_WORKSPACE_GONE_MESSAGE });
            return undefined;
        }
        if (!root || !path.isAbsolute(root) || !this.isExistingDirectory(root)) {
            res.status(400).json({ error: 'Missing or invalid "root" query parameter.' });
            return undefined;
        }
        if (!this.auth.assertWorkspacePathOwned(req, res, root, 'git_review')) {
            return undefined;
        }
        let inside: string;
        try {
            inside = (await this.git(root, ['rev-parse', '--is-inside-work-tree'])).trim();
        } catch (error) {
            this.answerRepositoryCheckFailure(res, root, error);
            return undefined;
        }
        if (inside !== 'true') {
            res.status(400).json({ error: 'The given root is not a git repository.' });
            return undefined;
        }
        return root;
    }

    /**
     * Why `git rev-parse` failed decides the answer: only git saying "not a git repository" is a 400 (the client reads it
     * as a workspace that is gone). A git that could not start or finish (no free pids/threads, memory or file handles
     * in the tenant, a timeout) is a 503 the client may retry; the repository is fine. Anything else is a 500.
     */
    protected answerRepositoryCheckFailure(res: Response, root: string, error: unknown): void {
        const failure = error as { code?: unknown; stderr?: unknown; message?: unknown; killed?: unknown; signal?: unknown } | undefined;
        const text = `${typeof failure?.stderr === 'string' ? failure.stderr : ''}\n${typeof failure?.message === 'string' ? failure.message : ''}`;
        if (/not a git repository/i.test(text)) {
            res.status(400).json({ error: 'The given root is not a git repository.' });
            return;
        }
        if (isQaapTransientGitFailure(failure?.code, text, failure?.killed === true || !!failure?.signal)) {
            console.warn('[qaap-git-review] repository check could not run git', JSON.stringify({ root, error: this.errorMessage(error) }));
            res.status(503).json({ error: 'Git could not run right now. Try again.', retryable: true });
            return;
        }
        console.warn('[qaap-git-review] repository check failed', JSON.stringify({ root, error: this.errorMessage(error) }));
        res.status(500).json({ error: this.errorMessage(error) });
    }

    protected async handleDiff(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepository(req, res);
        if (!root) {
            return;
        }
        const file = this.sanitizeRelativePath(req.query.file);
        if (!file) {
            res.status(400).json({ error: 'Missing or invalid "file" query parameter.' });
            return;
        }
        const baseCommit = await this.parseBaseCommit(root, req.query.baseCommit, res);
        if (baseCommit === null) {
            return;
        }
        try {
            const state = await this.resolveFileDiffState(root, file);
            const patch = baseCommit
                ? await this.computeFileDiffSinceBaseline(root, file, baseCommit, state)
                : await this.computeFileDiff(root, file, state);
            const hunks = parseUnifiedDiff(patch);
            const binary = isBinaryGitPatch(patch);
            const metadataOnlyUntracked = !patch.trim() && await this.isMetadataOnlyUntrackedFile(root, file, state);
            if (!binary && hunks.length === 0 && !patch.trim() && !metadataOnlyUntracked) {
                res.status(409).json({ error: 'Git reports this file as changed, but returned no diff data. Refresh and retry.' });
                return;
            }
            sendJsonMaybeCompressed(req, res, {
                path: file,
                binary,
                kind: binary ? 'binary' : hunks.length > 0 ? 'text' : 'metadata',
                hunks,
            } satisfies QaapGitFileDiffResponse);
        } catch (error) {
            // Per-file diff failures are invisible in the UI accordion — leave a server-side trace
            // so a hosted deployment's journal shows which git invocation failed and why.
            console.warn('[qaap-git-review] diff failed', JSON.stringify({ root, file, error: this.errorMessage(error) }));
            res.status(error instanceof QaapGitDiffTooLargeError ? 413 : 500).json({ error: this.errorMessage(error) });
        }
    }

    protected async handleHistory(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepository(req, res);
        if (!root) {
            return;
        }
        try {
            const [branch, commits] = await Promise.all([
                this.readCurrentBranch(root),
                this.collectHistory(root),
            ]);
            sendJsonMaybeCompressed(req, res, { root, branch, commits } satisfies QaapGitHistoryResponse);
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    protected async handleBranches(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepository(req, res);
        if (!root) {
            return;
        }
        try {
            const [current, branches] = await Promise.all([
                this.readCurrentBranch(root),
                this.listLocalBranches(root),
            ]);
            sendJsonMaybeCompressed(req, res, { root, current, branches } satisfies QaapGitBranchesResponse);
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    protected async handleCheckout(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const branch = this.sanitizeBranchName(req.body?.branch);
        if (!branch) {
            res.status(400).json({ error: 'Missing or invalid "branch" in request body.' });
            return;
        }
        try {
            await this.git(root, ['checkout', branch]);
            res.json({ ok: true, branch: await this.readCurrentBranch(root) ?? branch });
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    protected async handleDeleteBranch(req: Request, res: Response): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const branch = this.sanitizeBranchName(req.body?.branch);
        if (!branch) {
            res.status(400).json({ error: 'Missing or invalid "branch" in request body.' });
            return;
        }
        try {
            const current = await this.readCurrentBranch(root);
            if (current === branch) {
                res.status(409).json({ error: 'Cannot delete the currently checked-out branch. Switch to another branch first.' });
                return;
            }
            await this.deleteLocalBranch(root, branch);
            res.json({ ok: true, branch });
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    /** Remove any linked worktrees checked out on `branch`, then force-delete the local branch ref. */
    protected async deleteLocalBranch(root: string, branch: string): Promise<void> {
        for (const worktreePath of await this.listWorktreePathsForBranch(root, branch)) {
            await this.git(root, ['worktree', 'remove', '--force', worktreePath]);
        }
        await this.git(root, ['branch', '-D', branch]);
    }

    protected async listWorktreePathsForBranch(root: string, branch: string): Promise<string[]> {
        try {
            const out = await this.git(root, ['worktree', 'list', '--porcelain']);
            return this.parseWorktreePathsForBranch(out, branch);
        } catch {
            return [];
        }
    }

    protected parseWorktreePathsForBranch(porcelain: string, branch: string): string[] {
        const matches: string[] = [];
        for (const block of porcelain.split('\n\n')) {
            const trimmed = block.trim();
            if (!trimmed) {
                continue;
            }
            let worktreePath: string | undefined;
            let worktreeBranch: string | undefined;
            for (const line of trimmed.split('\n')) {
                if (line.startsWith('worktree ')) {
                    worktreePath = line.slice('worktree '.length);
                } else if (line.startsWith('branch refs/heads/')) {
                    worktreeBranch = line.slice('branch refs/heads/'.length);
                }
            }
            if (worktreePath && worktreeBranch === branch) {
                matches.push(worktreePath);
            }
        }
        return matches;
    }

    /** True when `sha` names an existing commit in the repository (never throws). */
    protected async commitExists(root: string, sha: string): Promise<boolean> {
        return this.git(root, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);
    }

    /**
     * Validates an optional task `baseCommit` (query or body). `undefined` when absent, the SHA when valid,
     * `null` after answering 400 for a malformed or missing commit.
     */
    protected async parseBaseCommit(root: string, raw: unknown, res: Response): Promise<string | undefined | null> {
        if (raw === undefined) {
            return undefined;
        }
        if (typeof raw !== 'string' || !BASE_COMMIT_PATTERN.test(raw) || !(await this.commitExists(root, raw))) {
            res.status(400).json({ error: 'Missing or invalid "baseCommit" parameter.' });
            return null;
        }
        return raw;
    }

    /**
     * True when `file` is in the baseline commit's tree (the baseline includes pre-task untracked files).
     * Any git failure rejects: a failed lookup must never read as "not in the baseline" (callers delete).
     */
    protected async existsAtCommit(root: string, baseCommit: string, file: string): Promise<boolean> {
        return await this.lsTreeEntry(root, baseCommit, file) !== undefined;
    }

    /** Mode and blob id of `file` in `treeish`, or `undefined` when absent. Rejects when git fails. */
    protected async lsTreeEntry(root: string, treeish: string, file: string): Promise<QaapGitTreeEntry | undefined> {
        return (await this.lsTreeEntries(root, treeish, [file])).get(file);
    }

    /**
     * Mode and object id of each of `files` in `treeish`; absent files are left out. One git run per
     * {@link GIT_PATH_ARGS_BUDGET} of paths, not one per file. Rejects when git fails.
     */
    protected async lsTreeEntries(root: string, treeish: string, files: readonly string[]): Promise<Map<string, QaapGitTreeEntry>> {
        const wanted = new Set(files);
        const entries = new Map<string, QaapGitTreeEntry>();
        for (const chunk of this.chunkByArgumentLength(files, file => file.length)) {
            // `-t` keeps a directory listed when a path below it is asked for in the same run (a file that became a
            // directory). It lists parent directories too, so only the exact paths asked for are taken.
            const output = await this.git(root, ['--literal-pathspecs', 'ls-tree', '-t', '-z', treeish, '--', ...chunk]);
            for (const record of output.split('\0')) {
                const tab = record.indexOf('\t');
                const file = record.slice(tab + 1);
                if (tab < 0 || !wanted.has(file)) {
                    continue;
                }
                const [mode, , sha] = record.slice(0, tab).split(' ');
                entries.set(file, { mode, sha });
            }
        }
        return entries;
    }

    /** `items` in order, split so each part's argument length stays under {@link GIT_PATH_ARGS_BUDGET} (always at least one item). */
    protected chunkByArgumentLength<T>(items: readonly T[], lengthOf: (item: T) => number): T[][] {
        const chunks: T[][] = [];
        let length = 0;
        for (const item of items) {
            const itemLength = lengthOf(item) + 1;
            if (chunks.length === 0 || length + itemLength > GIT_PATH_ARGS_BUDGET) {
                chunks.push([]);
                length = 0;
            }
            chunks[chunks.length - 1].push(item);
            length += itemLength;
        }
        return chunks;
    }

    /**
     * Patch of one file against the task baseline: the baseline tree against a snapshot of the worktree.
     * Pre-task dirt is not part of the patch, and a file the task created shows as added.
     */
    protected async computeFileDiffSinceBaseline(root: string, file: string, baseCommit: string, state: QaapGitFileDiffState | undefined): Promise<string> {
        const pathspec = state?.oldPath && state.oldPath !== file ? [state.oldPath, file] : [file];
        const scoped = await this.computeScopedBaselineDiff(root, baseCommit, pathspec);
        if (scoped !== undefined) {
            return this.enforceFileDiffLimit(scoped);
        }
        // The scoped index cannot match the worktree snapshot exactly for this path: take the full snapshot instead.
        const tree = await this.snapshotTaskTree(root, false);
        return this.enforceFileDiffLimit(await this.git(root, ['--literal-pathspecs', 'diff', ...PATCH_SAFETY_FLAGS, baseCommit, tree, '--', ...pathspec]));
    }

    /**
     * Patch of `pathspec` against the task baseline, computed from a throwaway index that holds only those paths, so its
     * cost does not grow with the repository. The index gets the entries a full worktree snapshot would give them: the
     * real index's tracked entries, then `git add -A` over the tracked and untracked (non-ignored) files on disk. The real
     * index is only read. Returns `undefined` whenever that cannot be guaranteed to match the snapshot: a conflict, a
     * skip-worktree or assume-unchanged entry, a nested repository or gitlink, or any git failure. The caller then takes
     * the full snapshot. The throwaway index is always removed.
     */
    protected async computeScopedBaselineDiff(root: string, baseCommit: string, pathspec: readonly string[]): Promise<string | undefined> {
        let entries: readonly QaapScopedIndexEntry[];
        let untracked: readonly string[];
        // git reads an ancestor .gitattributes from the index when its worktree copy is missing: list those files as well.
        const attributeFiles = this.ancestorAttributeFiles(pathspec);
        try {
            // One listing for everything: the index entries (with `-v`, assume-unchanged is `h` and skip-worktree `S`), the
            // untracked files that `git add` would take, and, with `-d`, the deleted entries as `R` records.
            const listed = this.parseScopedIndexListing(
                await this.git(root, ['--literal-pathspecs', 'ls-files', '-s', '-v', '-o', '-d', '--exclude-standard', '-z', '--', ...pathspec, ...attributeFiles]),
                pathspec,
                attributeFiles,
            );
            if (!listed) {
                return undefined;
            }
            ({ entries, untracked } = listed);
        } catch {
            return undefined;
        }
        // `ls-files -o` lists a nested repository as "dir/": it needs a gitlink, which the scoped index does not build.
        if (untracked.some(entry => entry.endsWith('/'))) {
            return undefined;
        }
        if (entries.length === 0 && untracked.length === 0) {
            // Nothing in the index or on disk: the snapshot has no entry for these paths, so the diff is their deletion.
            return this.git(root, ['--literal-pathspecs', 'diff', ...PATCH_SAFETY_FLAGS, baseCommit, GIT_EMPTY_TREE_SHA, '--', ...pathspec]).catch(() => undefined);
        }
        const indexDir = await resolveTemporaryIndexDir(root, (cwd, args) => this.gitResult(cwd, args));
        if (!indexDir) {
            return undefined;
        }
        const indexFile = assertTemporaryIndexFile(path.join(indexDir, `qaap-diff-${randomUUID()}.index`), root);
        const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: indexFile };
        try {
            for (const chunk of this.chunkByArgumentLength(entries, entry => entry.path.length + entry.sha.length + entry.mode.length + 16)) {
                const seeded = await this.gitWithIndexFile(root, ['update-index', '--add', ...chunk.flatMap(entry => ['--cacheinfo', entry.mode, entry.sha, entry.path])], env);
                if (seeded.status !== 0) {
                    return undefined;
                }
            }
            // Explicit paths only: a pathspec that matches nothing makes `git add` fail, and a path that is only in the index
            // (deleted from disk) still matches there, so it is staged as a removal, as the snapshot does.
            const candidates = [...new Set([...entries.map(entry => entry.path), ...untracked])];
            for (const chunk of this.chunkByArgumentLength(candidates, candidate => candidate.length)) {
                const added = await this.gitWithIndexFile(root, ['--literal-pathspecs', 'add', '-A', '--', ...chunk], env);
                if (added.status !== 0) {
                    return undefined;
                }
            }
            const diff = await this.gitWithIndexFile(root, ['--literal-pathspecs', 'diff', '--cached', ...PATCH_SAFETY_FLAGS, baseCommit, '--', ...pathspec], env);
            return diff.status === 0 ? diff.stdout : undefined;
        } finally {
            await this.removeGitDirFiles(root, [indexFile, `${indexFile}.lock`]);
        }
    }

    /** `.gitattributes` of the root and of every ancestor directory of each path: the files git reads for filters and eol. */
    protected ancestorAttributeFiles(pathspec: readonly string[]): string[] {
        const files = new Set(['.gitattributes']);
        for (const item of pathspec) {
            const parts = item.split('/');
            for (let depth = 1; depth < parts.length; depth++) {
                files.add(`${parts.slice(0, depth).join('/')}/.gitattributes`);
            }
        }
        return [...files];
    }

    /**
     * Index entries and untracked paths of `ls-files -s -v -o -d -z` over the requested paths and their ancestors'
     * `.gitattributes`, or `undefined` when the scoped index could differ from the snapshot. A requested path is read as a
     * file: its plain `H` entry is seeded, its `R` record (deleted on disk) is ignored since the `H` record of the same path
     * covers it, and anything else (a conflict, skip-worktree `S`, assume-unchanged `h`, a gitlink) falls back. An ancestor
     * `.gitattributes` is only read by git: a plain tracked or untracked one is dropped; a deleted, skip-worktree or
     * assume-unchanged one is read from the index by git, which the scoped index does not hold, so it falls back. Any other
     * path, such as a descendant of a requested directory, falls back too. `-v` is what makes assume-unchanged visible:
     * `-t` tags those entries `H` too.
     */
    protected parseScopedIndexListing(
        listing: string,
        requested: readonly string[],
        attributeFiles: readonly string[],
    ): { entries: QaapScopedIndexEntry[]; untracked: string[] } | undefined {
        const exact = new Set(requested);
        const attributes = new Set(attributeFiles);
        const entries: QaapScopedIndexEntry[] = [];
        const untracked: string[] = [];
        for (const record of listing.split('\0')) {
            if (!record) {
                continue;
            }
            const parsed = this.parseIndexListingRecord(record);
            if (!parsed) {
                return undefined;
            }
            const { tag, mode, sha, stage, path: entryPath } = parsed;
            if (exact.has(entryPath)) {
                if (tag === 'R') {
                    continue;
                }
                if (tag === '?') {
                    untracked.push(entryPath);
                    continue;
                }
                if (tag !== 'H' || stage !== '0' || mode === GITLINK_MODE) {
                    return undefined;
                }
                entries.push({ mode, sha, path: entryPath });
            } else if (attributes.has(entryPath) && !requested.some(item => entryPath.startsWith(`${item}/`))) {
                if (tag === '?' || (tag === 'H' && stage === '0' && mode !== GITLINK_MODE)) {
                    continue;
                }
                return undefined;
            } else {
                return undefined;
            }
        }
        return { entries, untracked };
    }

    /** One record of `ls-files -s -v -o -d -z`: a `?` untracked path, or an index entry with its tag, mode, sha and stage. */
    protected parseIndexListingRecord(record: string): { tag: string; mode: string; sha: string; stage: string; path: string } | undefined {
        if (record.startsWith('? ')) {
            return { tag: '?', mode: '', sha: '', stage: '0', path: record.slice(2) };
        }
        const match = /^(.) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(record);
        if (!match) {
            return undefined;
        }
        return { tag: match[1], mode: match[2], sha: match[3], stage: match[4], path: match[5] };
    }

    /**
     * Forgets the worktree snapshot a `/changes` read may still reuse: a write that changed the worktree has made it stale.
     * A snapshot that is still running started before the write, so it is not reused either once it finishes.
     */
    protected invalidateTaskSnapshot(root: string): void {
        const entry = this.taskSnapshots.get(root);
        if (entry) {
            entry.tree = undefined;
            entry.startedAt = 0;
        }
    }

    /**
     * Changed files between the task baseline commit and the current worktree, so pre-existing dirt
     * is excluded and untracked files are included. `reuseSnapshot` lets a read reuse a snapshot taken
     * moments ago; writes and per-file diffs always take a fresh one.
     */
    protected async collectChangedFilesSinceBaseline(root: string, baseCommit: string, reuseSnapshot = false): Promise<QaapGitChangedFile[]> {
        return this.diffTaskTree(root, baseCommit, await this.snapshotTaskTree(root, reuseSnapshot));
    }

    /** Changed files between `baseCommit` and a worktree snapshot `tree`. */
    protected async diffTaskTree(root: string, baseCommit: string, tree: string): Promise<QaapGitChangedFile[]> {
        const diff = await computeTreeDiff(root, baseCommit, tree, (cwd, args) => this.gitResult(cwd, args));
        if (!diff) {
            throw new Error('Could not diff the worktree against the task baseline.');
        }
        return diff.files.map(file => ({
            path: file.path,
            ...(file.oldPath ? { oldPath: file.oldPath } : {}),
            status: file.status,
            adds: file.added,
            dels: file.removed,
            staged: false,
        }));
    }

    /**
     * Snapshot tree of the worktree, shared per repository. A read that finds a snapshot running joins it only
     * when that snapshot started after the read arrived; otherwise it waits and takes one that did. A write never
     * joins: it waits for the running snapshot and takes its own. A direct read may reuse a snapshot started
     * within {@link TASK_SNAPSHOT_REUSE_MS}. Rejects when the snapshot fails.
     */
    protected async snapshotTaskTree(root: string, reuseSnapshot: boolean, requiredAfter?: number): Promise<string> {
        const arrivedAt = requiredAfter ?? Date.now();
        let entry = this.taskSnapshots.get(root);
        if (!entry) {
            entry = { startedAt: 0 };
            this.taskSnapshots.set(root, entry);
        }
        const running = entry.inflight;
        if (running) {
            // `running` is deadline-bound (see below): waiting on it can never hang this read.
            if (!reuseSnapshot) {
                await running.catch(() => undefined);
                return this.snapshotTaskTree(root, false, arrivedAt);
            }
            const joinedStartedAt = entry.startedAt;
            const tree = await running;
            if (joinedStartedAt >= arrivedAt) {
                return tree;
            }
            return this.snapshotTaskTree(root, true, arrivedAt);
        }
        if (reuseSnapshot && requiredAfter === undefined && entry.tree !== undefined && Date.now() - entry.startedAt < TASK_SNAPSHOT_REUSE_MS) {
            return entry.tree;
        }
        const current = entry;
        current.startedAt = Date.now();
        // Bounded for the read that starts it and every read that joins it: past the deadline they all fail and the
        // entry is freed, so the next read snapshots afresh (each snapshot uses its own throwaway index).
        const controller = new AbortController();
        const snapshot: Promise<string> = qaapWithDeadline(this.takeTaskSnapshot(root, controller.signal), this.taskSnapshotDeadlineMs,
            `Snapshotting the worktree took longer than ${Math.ceil(this.taskSnapshotDeadlineMs / 1000)} seconds.`, controller)
            .then(tree => {
                current.tree = tree;
                return tree;
            })
            .finally(() => {
                if (current.inflight === snapshot) {
                    current.inflight = undefined;
                }
            });
        current.inflight = snapshot;
        return snapshot;
    }

    /** One snapshot of the worktree through a throwaway index seeded from the real index (never written). */
    protected async takeTaskSnapshot(root: string, signal?: AbortSignal): Promise<string> {
        const indexDir = await resolveTemporaryIndexDir(root, (cwd, args) => this.gitResult(cwd, args, signal));
        signal?.throwIfAborted();
        const tree = indexDir
            ? await snapshotWorktreeTree(root, (cwd, args, env, timeoutMs) => this.gitWithIndexFile(cwd, args, env, timeoutMs, signal), indexDir, path.join(indexDir, 'index'),
                this.runsGitInTenant() ? {
                    // `cp -p` keeps the timestamps the racy-git check relies on, like copyIndexKeepingTimes.
                    copyIndex: (source, target) => this.runTenantCommand(root, 'cp', ['-p', '--', source, target], this.tenantHelperTimeoutMs, signal),
                    // Always clean up the temporary index, even after cancellation.
                    remove: files => this.removeGitDirFiles(root, files),
                } : undefined)
            : undefined;
        if (!tree) {
            throw new Error('Could not snapshot the worktree for the task baseline.');
        }
        return tree;
    }

    /**
     * Phase one of a task commit, and everything that can refuse it: the tree HEAD would have with only the
     * task's paths applied. Touches only a throwaway index, so a refusal leaves the branch and index alone.
     * Refuses (409) a file whose pre-task dirt the task also changed: its task part cannot be split out.
     */
    protected async planTaskCommit(root: string, baseCommit: string): Promise<QaapTaskCommitPlan> {
        const tree = await this.snapshotTaskTree(root, false);
        const changed = await this.diffTaskTree(root, baseCommit, tree);
        const paths = [...new Set(changed.flatMap(entry => entry.oldPath ? [entry.path, entry.oldPath] : [entry.path]))];
        if (paths.length === 0) {
            throw new Error('Nothing to commit: the task has no changes since it started.');
        }
        const headCommit = await this.readHeadCommit(root);
        const [baseEntries, headEntries, taskEntries] = await Promise.all([
            this.lsTreeEntries(root, baseCommit, paths),
            headCommit ? this.lsTreeEntries(root, headCommit, paths) : Promise.resolve(new Map<string, QaapGitTreeEntry>()),
            this.lsTreeEntries(root, tree, paths),
        ]);
        for (const file of paths) {
            const baseEntry = baseEntries.get(file);
            const headEntry = headEntries.get(file);
            const taskEntry = taskEntries.get(file);
            const sameAsHead = (a: { sha: string } | undefined, b: { sha: string } | undefined): boolean => a?.sha === b?.sha;
            if (!sameAsHead(baseEntry, headEntry) && !sameAsHead(taskEntry, headEntry)
                && !(headCommit && await this.baselineMatchesEarlierHead(root, headCommit, file, baseEntry))) {
                throw new QaapGitBaselineConflictError(file);
            }
        }
        const newTree = await this.overlayTreePaths(root, headCommit, tree, paths);
        const headTree = headCommit ? (await this.git(root, ['rev-parse', `${headCommit}^{tree}`])).trim() : undefined;
        if (newTree === headTree) {
            throw new Error('Nothing to commit: the task changes are already in HEAD.');
        }
        return { newTree, paths, headCommit };
    }

    /**
     * Whether the baseline's version of `file` is one that HEAD's own history held. Then the baseline differing
     * from HEAD is not pre-task dirt: HEAD moved on after the baseline (the agent ran `git commit` mid-task, then
     * edited the file again), and the task's change since then can still be committed. Real pre-task dirt is an
     * uncommitted version no commit ever held. Looks at the last {@link TASK_BASELINE_HISTORY_COMMITS} commits that
     * touched the file and the state before each (absent counts: a file the task created and the agent committed).
     * A user who reverted the file by hand to an older committed version before the task is read as clean: the
     * commit then carries that revert too, and nothing is lost.
     */
    protected async baselineMatchesEarlierHead(root: string, headCommit: string, file: string, baseEntry: { readonly sha: string } | undefined): Promise<boolean> {
        const listed = await this.git(root, ['--literal-pathspecs', 'rev-list', '--parents', '-n', String(TASK_BASELINE_HISTORY_COMMITS), headCommit, '--', file]);
        const versions = new Set<string>();
        for (const line of listed.split('\n')) {
            const [commit, ...parents] = line.trim().split(/\s+/).filter(Boolean);
            if (!commit) {
                continue;
            }
            if (parents.length === 0) {
                versions.add(''); // the file did not exist before the root commit
            }
            versions.add(commit);
            parents.forEach(parent => versions.add(parent));
        }
        for (const version of versions) {
            const entry = version ? await this.lsTreeEntry(root, version, file) : undefined;
            if (entry?.sha === baseEntry?.sha) {
                return true;
            }
        }
        return false;
    }

    /**
     * The tree of `startCommit` (empty when undefined) with each of `paths` taken from `sourceTree`: added or
     * replaced when `sourceTree` has it, removed when it does not. Built in a throwaway index, so the real index,
     * the branch and the worktree are left alone.
     */
    protected async overlayTreePaths(root: string, startCommit: string | undefined, sourceTree: string, paths: readonly string[]): Promise<string> {
        const gitDir = await resolveTemporaryIndexDir(root, (cwd, args) => this.gitResult(cwd, args));
        if (!gitDir) {
            throw new Error('Could not locate the repository git directory for the task commit.');
        }
        const indexFile = assertTemporaryIndexFile(path.join(gitDir, `qaap-commit-${randomUUID()}.index`), root);
        const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: indexFile };
        try {
            if (startCommit) {
                await this.mustRunWithIndex(root, ['read-tree', startCommit], env);
            }
            const entries = await this.lsTreeEntries(root, sourceTree, paths);
            const added: { readonly file: string; readonly entry: QaapGitTreeEntry }[] = [];
            const removed: string[] = [];
            for (const file of paths) {
                const entry = entries.get(file);
                // A directory there means the file is gone; the files below it are paths of their own.
                if (entry && entry.mode !== TREE_MODE) {
                    added.push({ file, entry });
                } else {
                    removed.push(file);
                }
            }
            // Removals first: a file can only take the place of a directory once the files below it are out. Never
            // `--replace` (nor `--index-info`, which implies it): it would silently drop files HEAD has below that
            // path and the task does not list. Such a commit is refused instead.
            for (const chunk of this.chunkByArgumentLength(removed, file => file.length)) {
                await this.mustRunWithIndex(root, ['update-index', '--force-remove', '--', ...chunk], env);
            }
            for (const chunk of this.chunkByArgumentLength(added, ({ file, entry }) => '--cacheinfo'.length + entry.mode.length + entry.sha.length + file.length + 3)) {
                await this.mustRunWithIndex(root, ['update-index', '--add', ...chunk.flatMap(({ file, entry }) => ['--cacheinfo', entry.mode, entry.sha, file])], env);
            }
            return (await this.mustRunWithIndex(root, ['write-tree'], env)).trim();
        } finally {
            await this.removeGitDirFiles(root, [indexFile, `${indexFile}.lock`]);
        }
    }

    /**
     * The task baseline after a task commit: the old baseline with the committed paths at their committed content.
     * Without it the next commit of a file the task already committed and changed again reads as "pre-task dirt the
     * task also changed" (baseline != HEAD and worktree != HEAD) and is refused with 409. Pre-task dirt is kept: a
     * file that had it was never committed (that is the 409 case), so its baseline entry does not move. A ref keeps
     * the commit alive against `git gc`. Undefined when it cannot be built; the commit itself already succeeded.
     */
    protected async advanceTaskBaseline(root: string, baseCommit: string, plan: QaapTaskCommitPlan): Promise<string | undefined> {
        try {
            const tree = await this.overlayTreePaths(root, baseCommit, plan.newTree, plan.paths);
            const commit = (await this.git(root, ['commit-tree', tree, '-p', baseCommit, '-m', 'qaap: task baseline after commit'])).trim();
            if (!/^[0-9a-f]{40,64}$/.test(commit)) {
                return undefined;
            }
            await this.git(root, ['update-ref', `refs/qaap/task-baselines/${commit}`, commit]);
            return commit;
        } catch {
            return undefined;
        }
    }

    /**
     * Phase two: creates the commit from a plan and moves the branch. Returns a warning when the real index could
     * not be brought in step for the committed paths; the commit itself is made and must not be reported as failed.
     */
    protected async writeTaskCommit(root: string, message: string, plan: QaapTaskCommitPlan): Promise<string | undefined> {
        const commitArgs = ['commit-tree', plan.newTree, ...(plan.headCommit ? ['-p', plan.headCommit] : []), '-m', message];
        const newCommit = (await this.git(root, commitArgs)).trim();
        await this.git(root, plan.headCommit
            ? ['update-ref', '-m', 'commit: task changes', 'HEAD', newCommit, plan.headCommit]
            : ['update-ref', 'HEAD', newCommit]);
        return this.resetCommittedPaths(root, plan.paths);
    }

    /**
     * Brings the real index in step with the new HEAD for the committed paths only. Retries once; when it still
     * fails, the commit stays and the caller gets a warning, because a later `git commit` would revert the task.
     */
    protected async resetCommittedPaths(root: string, paths: readonly string[]): Promise<string | undefined> {
        // Pathspecs on stdin, not arguments (a large task would overflow the argument list, E2BIG) and not a
        // file: in a task worktree the git directory belongs to the agent uid, which the backend cannot write.
        const pathspecs = paths.map(file => `${file}\0`).join('');
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await this.gitStdin(root, ['--literal-pathspecs', 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul'], pathspecs);
                return undefined;
            } catch {
                // Retry once below.
            }
        }
        return INDEX_RESET_WARNING;
    }

    /**
     * Removes an untracked file or directory of the worktree with `git clean`, so it runs where git runs (the
     * agent uid in a per-tenant backend, which owns what the agent created). A nested repository is kept.
     */
    protected async removeUntrackedPath(root: string, file: string): Promise<void> {
        await this.removeUntrackedPaths(root, [file]);
    }

    protected async removeUntrackedPaths(root: string, files: readonly string[]): Promise<void> {
        for (const chunk of this.chunkByArgumentLength(files, candidate => candidate.length)) {
            await this.git(root, ['--literal-pathspecs', 'clean', '-f', '-d', '-x', '-q', '--', ...chunk]);
        }
    }

    /**
     * Best-effort removal of throwaway files in the repository's git directory (temporary indexes and their
     * locks). In a task worktree that directory belongs to the agent uid, so the tenant removes them there.
     */
    protected async removeGitDirFiles(root: string, files: readonly string[]): Promise<void> {
        if (this.runsGitInTenant()) {
            await this.runTenantCommand(root, 'rm', ['-f', '--', ...files]).catch(() => undefined);
            return;
        }
        await Promise.all(files.map(file => fs.promises.rm(file, { force: true }).catch(() => undefined)));
    }

    /**
     * Runs a non-git helper (`rm`, `cp`) through the tenant executor, as git runs; rejects on a non-zero exit. Bounded
     * like {@link gitInTenant}: on timeout the process group is killed and the call rejects once it has closed (or
     * after a grace period), so a stuck helper can never hold the shared worktree snapshot.
     */
    protected async runTenantCommand(root: string, file: string, args: readonly string[], timeoutMs: number = this.tenantHelperTimeoutMs, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        if (!this.tenantProcess) {
            throw new Error('Hosted git execution is unavailable: the tenant worker is not bound.');
        }
        const child = await this.tenantProcess.spawnArgvPreparedAsync(file, args, {
            cwd: root,
            env: this.tenantProcess.resolveProcessEnv(root, { PATH: process.env.PATH ?? '/usr/bin:/bin' }),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: true,
            shortLived: true,
        });
        await this.collectTenantOutput(child, timeoutMs, { helper: file, signal });
    }

    /** HEAD commit id, or `undefined` in a repository without commits. */
    protected async readHeadCommit(root: string): Promise<string | undefined> {
        return this.git(root, ['rev-parse', '--verify', '-q', 'HEAD']).then(out => out.trim() || undefined, () => undefined);
    }

    /** Runs a git command against a throwaway index; rejects with its stderr when it fails. */
    protected async mustRunWithIndex(root: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
        const result = await this.gitWithIndexFile(root, args, env);
        if (result.status !== 0) {
            throw new Error(`git ${args[0]} failed while building the task commit.`);
        }
        return result.stdout;
    }

    /** Runs a hardened git command and reports its exit status instead of rejecting. */
    protected async gitResult(root: string, args: readonly string[], signal?: AbortSignal): Promise<QaapTreeGitResult> {
        try {
            return { status: 0, stdout: await this.git(root, [...args], signal) };
        } catch (error) {
            const code = (error as { code?: unknown }).code;
            return { status: typeof code === 'number' ? code : 1, stdout: '' };
        }
    }

    /**
     * Runs a hardened git command with `GIT_INDEX_FILE` pointed at a throwaway index; never rejects.
     * Refuses an unset index or the repository's real index. On timeout the child is killed and this
     * resolves only after it has exited, so the caller may remove the index afterwards.
     */
    protected async gitWithIndexFile(root: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number = QAAP_GIT_TREE_ADD_ALL_TIMEOUT_MS, signal?: AbortSignal): Promise<QaapTreeGitResult> {
        signal?.throwIfAborted();
        const indexFile = assertTemporaryIndexFile(env.GIT_INDEX_FILE, root);
        const gitArgs = this.hardenedGitArgs(args);
        const indexEnv: NodeJS.ProcessEnv = { GIT_INDEX_FILE: indexFile };
        const run = this.runsGitInTenant()
            ? this.gitInTenant(root, gitArgs, undefined, indexEnv, timeoutMs, signal)
            : new Promise<string>((resolve, reject) => {
                // execFile kills with SIGKILL on timeout and calls back only after the child has exited.
                execFile('git', gitArgs, { cwd: root, maxBuffer: GIT_MAX_BUFFER, timeout: timeoutMs, signal, killSignal: 'SIGKILL', env: { ...qaapGitReadEnv(), ...indexEnv } }, (error, stdout) => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve(stdout);
                    }
                });
            });
        return run.then(stdout => ({ status: 0, stdout }), (error: unknown) => {
            const code = (error as { code?: unknown }).code;
            return { status: typeof code === 'number' ? code : 1, stdout: '' };
        });
    }

    protected async collectChangedFiles(root: string): Promise<QaapGitChangedFile[]> {
        // Status and numstat read the same index and tree but do not depend on each other: start both at once.
        const [status, counts] = await Promise.all([
            this.git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
            this.combinedNumstat(root),
        ]);
        const files: QaapGitChangedFile[] = [];
        // Untracked files have no numstat row; their lines are counted after the list is built, in the same order.
        const uncountedIndexes: number[] = [];
        const entries = status.split('\0');
        for (let index = 0; index < entries.length; index++) {
            const entry = entries[index];
            if (entry.length < 4) {
                continue;
            }
            const indexStatus = entry[0];
            const worktreeStatus = entry[1];
            const filePath = entry.slice(3);
            const renamed = indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C';
            const oldPath = renamed ? entries[++index] : undefined;
            const untracked = indexStatus === '?';
            const isStaged = !untracked && indexStatus !== ' ' && worktreeStatus === ' ';
            const stats = counts.get(filePath);
            if (stats === undefined && untracked) {
                uncountedIndexes.push(files.length);
            }
            files.push({
                path: filePath,
                ...(oldPath ? { oldPath } : {}),
                status: untracked ? 'U' : (worktreeStatus !== ' ' ? worktreeStatus : indexStatus),
                adds: stats?.adds ?? 0,
                dels: stats?.dels ?? 0,
                staged: isStaged,
            });
        }
        const lines = await this.countUntrackedLines(root, uncountedIndexes.map(fileIndex => files[fileIndex].path));
        uncountedIndexes.forEach((fileIndex, position) => {
            files[fileIndex].adds = lines[position];
        });
        return files;
    }

    /** Diff the final working-tree state against HEAD, including staged and unstaged edits together. */
    protected async computeFileDiff(root: string, file: string, knownState?: QaapGitFileDiffState): Promise<string> {
        const state = knownState ?? await this.readFileDiffState(root, file);
        // Include both sides so Git's rename detection is not suppressed by a one-sided pathspec.
        const pathspec = state?.oldPath ? [state.oldPath, file] : [file];
        let trackedPatch = '';
        try {
            trackedPatch = await this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, 'HEAD', '--', ...pathspec]);
        } catch {
            // Unborn repository: combine index and worktree patches below.
            const [staged, unstaged] = await Promise.all([
                this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, '--cached', '--', ...pathspec]).catch(() => ''),
                this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, '--', ...pathspec]).catch(() => ''),
            ]);
            trackedPatch = `${staged}\n${unstaged}`.trim();
        }
        if (trackedPatch.trim()) {
            return this.enforceFileDiffLimit(trackedPatch);
        }
        if (!state?.untracked) {
            return trackedPatch;
        }
        // Untracked file — diff against /dev/null so the whole file shows as added.
        try {
            return this.enforceFileDiffLimit(await this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, '--no-index', '--', '/dev/null', file]));
        } catch (error) {
            // `git diff --no-index` exits 1 when files differ; its stdout still holds the patch.
            const stdout = (error as { stdout?: string }).stdout;
            if (typeof stdout === 'string' && stdout.trim()) {
                return this.enforceFileDiffLimit(stdout);
            }
            // Git treats a symlink-to-directory as a directory in --no-index mode and emits no
            // patch. It is still a legitimate metadata-only untracked entry, like an empty file.
            if (await this.isMetadataOnlyUntrackedFile(root, file, state)) {
                return '';
            }
            throw error;
        }
    }

    protected enforceFileDiffLimit(patch: string): string {
        const size = Buffer.byteLength(patch, 'utf8');
        if (size > FILE_DIFF_RESPONSE_LIMIT) {
            throw new QaapGitDiffTooLargeError(size);
        }
        return patch;
    }

    /** Stats against the same final tree shown by /diff; fallback supports repositories without HEAD. */
    protected async combinedNumstat(root: string): Promise<Map<string, { adds: number; dels: number }>> {
        try {
            return await this.numstat(root, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD']);
        } catch {
            const [unstaged, staged] = await Promise.all([
                this.numstat(root, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z']).catch(() => new Map()),
                this.numstat(root, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat', '-z']).catch(() => new Map()),
            ]);
            for (const [file, value] of staged) {
                const current = unstaged.get(file);
                unstaged.set(file, {
                    adds: value.adds + (current?.adds ?? 0),
                    dels: value.dels + (current?.dels ?? 0),
                });
            }
            return unstaged;
        }
    }

    protected async readFileStatus(root: string, file: string): Promise<{
        readonly indexStatus: string;
        readonly worktreeStatus: string;
        readonly oldPath?: string;
    } | undefined> {
        const scoped = this.parseFileStatus((await this.git(root, [
            'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', file,
        ])), file);
        if (!scoped || (scoped.indexStatus !== 'A' && scoped.worktreeStatus !== 'A')) {
            return scoped;
        }
        // A one-path status can suppress rename detection and report the destination as `A`.
        // This fallback is skipped for the normal `/changes` snapshot path and only runs when a
        // caller requests an uncached apparent addition.
        const complete = this.parseFileStatus(await this.git(root, [
            'status', '--porcelain=v1', '-z', '--untracked-files=all',
        ]), file);
        return complete ?? scoped;
    }

    protected async readSingleFileStatusMap(root: string, file: string): Promise<Map<string, {
        readonly indexStatus: string;
        readonly worktreeStatus: string;
        readonly oldPath?: string;
    }>> {
        const status = await this.readFileStatus(root, file);
        return status ? new Map([[file, status]]) : new Map();
    }

    protected parseFileStatuses(output: string): Map<string, {
        readonly indexStatus: string;
        readonly worktreeStatus: string;
        readonly oldPath?: string;
    }> {
        const statuses = new Map<string, {
            readonly indexStatus: string;
            readonly worktreeStatus: string;
            readonly oldPath?: string;
        }>();
        const entries = output.split('\0');
        for (let index = 0; index < entries.length; index++) {
            const entry = entries[index];
            if (entry.length < 4) {
                continue;
            }
            const indexStatus = entry[0];
            const worktreeStatus = entry[1];
            const renamed = indexStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'R' || worktreeStatus === 'C';
            const oldPath = renamed ? entries[++index] : undefined;
            statuses.set(entry.slice(3), { indexStatus, worktreeStatus, ...(oldPath ? { oldPath } : {}) });
        }
        return statuses;
    }

    protected parseFileStatus(output: string, file: string): {
        readonly indexStatus: string;
        readonly worktreeStatus: string;
        readonly oldPath?: string;
    } | undefined {
        return this.parseFileStatuses(output).get(file);
    }

    protected async readFileDiffState(root: string, file: string): Promise<QaapGitFileDiffState | undefined> {
        const status = await this.readFileStatus(root, file);
        return status ? { untracked: status.indexStatus === '?', ...(status.oldPath ? { oldPath: status.oldPath } : {}) } : undefined;
    }

    protected async isMetadataOnlyUntrackedFile(root: string, file: string, knownState?: QaapGitFileDiffState): Promise<boolean> {
        const state = knownState ?? await this.readFileDiffState(root, file);
        if (!state?.untracked) {
            return false;
        }
        try {
            const stat = await fs.promises.lstat(path.join(root, file));
            return stat.isSymbolicLink() || (stat.isFile() && stat.size === 0);
        } catch {
            return false;
        }
    }

    protected rememberChangedFilesSnapshot(root: string, files: readonly QaapGitChangedFile[]): void {
        const states = new Map<string, QaapGitFileDiffState>();
        for (const file of files) {
            states.set(file.path, {
                untracked: file.status === 'U',
                ...(file.oldPath ? { oldPath: file.oldPath } : {}),
            });
        }
        this.changedFilesSnapshots.delete(root);
        this.changedFilesSnapshots.set(root, {
            expiresAt: Date.now() + CHANGED_FILES_SNAPSHOT_TTL_MS,
            files: states,
        });
        while (this.changedFilesSnapshots.size > CHANGED_FILES_SNAPSHOT_LIMIT) {
            const oldest = this.changedFilesSnapshots.keys().next().value as string | undefined;
            if (!oldest) {
                break;
            }
            this.changedFilesSnapshots.delete(oldest);
        }
    }

    protected async resolveFileDiffState(root: string, file: string): Promise<QaapGitFileDiffState | undefined> {
        const snapshot = this.changedFilesSnapshots.get(root);
        if (snapshot && snapshot.expiresAt >= Date.now()) {
            const state = snapshot.files.get(file);
            if (state) {
                return state;
            }
        } else if (snapshot) {
            this.changedFilesSnapshots.delete(root);
        }
        return this.readFileDiffState(root, file);
    }

    protected async collectHistory(root: string): Promise<QaapGitHistoryCommit[]> {
        const format = '%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D%x1e';
        const out = await this.git(root, ['log', '--decorate=short', '--date=iso-strict', `--pretty=format:${format}`, '-n', '80']);
        return out.split('\x1e')
            .map(entry => entry.trim())
            .filter(Boolean)
            .map(entry => {
                const [hash = '', shortHash = '', subject = '', authorName = '', authorEmail = '', authoredAt = '', refsRaw = ''] = entry.split('\x1f');
                return {
                    hash,
                    shortHash,
                    subject,
                    authorName,
                    authorEmail,
                    authoredAt,
                    refs: refsRaw.split(',').map(ref => ref.trim()).filter(Boolean),
                };
            });
    }

    protected async readCurrentBranch(root: string): Promise<string | undefined> {
        try {
            const name = (await this.git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
            return name && name !== 'HEAD' ? name : undefined;
        } catch {
            return undefined;
        }
    }

    /** Files changed + insertions/deletions of the just-created HEAD commit, for commit feedback. */
    protected async readLastCommitStat(root: string): Promise<{ files: number; insertions: number; deletions: number } | undefined> {
        try {
            // --numstat with an empty format prints only "<added>\t<deleted>\t<path>" rows for HEAD.
            const out = await this.git(root, ['show', '--no-ext-diff', '--no-textconv', '--numstat', '--format=', 'HEAD']);
            let files = 0;
            let insertions = 0;
            let deletions = 0;
            for (const line of out.split('\n')) {
                const parts = line.trim().split('\t');
                if (parts.length < 3) {
                    continue;
                }
                files += 1;
                // Binary files report "-"; count them as a changed file but add 0 lines.
                insertions += Number.parseInt(parts[0], 10) || 0;
                deletions += Number.parseInt(parts[1], 10) || 0;
            }
            return { files, insertions, deletions };
        } catch {
            return undefined;
        }
    }

    protected async listLocalBranches(root: string): Promise<string[]> {
        try {
            const out = await this.git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']);
            return out.split('\n').map(line => line.trim()).filter(Boolean);
        } catch {
            return [];
        }
    }

    protected async numstat(root: string, args: string[]): Promise<Map<string, { adds: number; dels: number }>> {
        const out = await this.git(root, args);
        const map = new Map<string, { adds: number; dels: number }>();
        // `-z` numstat output: "adds\tdels\t" followed by a NUL-terminated path.
        const tokens = out.split('\0');
        for (let i = 0; i < tokens.length; i++) {
            const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(tokens[i]);
            if (!match) {
                continue;
            }
            let filePath = match[3];
            if (!filePath && i + 1 < tokens.length) {
                // Rename/copy under -z: counts, NUL, old path, NUL, new path, NUL.
                const oldPath = tokens[++i];
                filePath = i + 1 < tokens.length ? tokens[++i] : oldPath;
            }
            map.set(filePath, {
                adds: match[1] === '-' ? 0 : Number(match[1]),
                dels: match[2] === '-' ? 0 : Number(match[2]),
            });
        }
        return map;
    }

    /**
     * Line counts of untracked files, at most {@link UNTRACKED_COUNT_CONCURRENCY} reads at a time. The result keeps the
     * order of `files`, so the caller can assign the counts back to the entries it built.
     */
    protected async countUntrackedLines(root: string, files: readonly string[]): Promise<number[]> {
        const counts = new Array<number>(files.length).fill(0);
        let next = 0;
        const worker = async (): Promise<void> => {
            while (next < files.length) {
                const index = next++;
                counts[index] = await this.countLines(root, files[index]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(UNTRACKED_COUNT_CONCURRENCY, files.length) }, () => worker()));
        return counts;
    }

    /**
     * Lines git would report for an untracked file, or 0 when git reports none: binary files (git's numstat shows "-"),
     * files above the diff limit (their diff is refused anyway), and anything that is not a regular file. A symlink is
     * never followed, so its target outside the repository is not read.
     */
    protected async countLines(root: string, file: string): Promise<number> {
        try {
            const target = path.join(root, file);
            const stat = await fs.promises.lstat(target);
            if (!stat.isFile() || stat.size > FILE_DIFF_RESPONSE_LIMIT) {
                return 0;
            }
            const content = await fs.promises.readFile(target);
            if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
                return 0;
            }
            return countTextLines(content.toString('utf8'));
        } catch {
            return 0;
        }
    }

    /**
     * Whether git runs through the tenant process executor (as the agent uid, inside the task sandbox when
     * one owns `root`) instead of as this process. A hosted platform always does. So does a per-tenant
     * backend: it is a rootless-container uid 0 without CAP_DAC_OVERRIDE, while the repository's object
     * directories belong to the agent uid, so a review commit, stage or discard run as this process failed
     * with `insufficient permission for adding an object to repository database` (prod, 1 Dec 2026).
     */
    protected runsGitInTenant(): boolean {
        // Fails closed: without a bound executor `gitInTenant` refuses instead of running git as this process.
        return isQaapHostedEnvironment() || isQaapTenantBackendMode();
    }

    protected git(root: string, args: string[], signal?: AbortSignal): Promise<string> {
        const gitArgs = this.hardenedGitArgs(args);
        if (this.runsGitInTenant()) {
            return this.gitInTenant(root, gitArgs, undefined, undefined, GIT_OPERATION_TIMEOUT_MS, signal);
        }
        return new Promise((resolve, reject) => {
            execFile('git', gitArgs, { cwd: root, maxBuffer: GIT_MAX_BUFFER, signal, env: qaapGitReadEnv() }, (error, stdout, stderr) => {
                if (error) {
                    reject(Object.assign(error, { stdout, stderr }));
                } else {
                    resolve(stdout);
                }
            });
        });
    }

    /** Run git feeding `input` on stdin (for `git apply -`). Rejects with stderr on non-zero exit. */
    protected gitStdin(root: string, args: string[], input: string): Promise<string> {
        const gitArgs = this.hardenedGitArgs(args);
        if (this.runsGitInTenant()) {
            return this.gitInTenant(root, gitArgs, input);
        }
        return new Promise((resolve, reject) => {
            const child = execFile('git', gitArgs, { cwd: root, maxBuffer: GIT_MAX_BUFFER, env: qaapGitReadEnv() }, (error, stdout, stderr) => {
                if (error) {
                    reject(Object.assign(error, { stdout, stderr }));
                } else {
                    resolve(stdout);
                }
            });
            // git may exit before it reads its input: the write then fails with EPIPE, and the exit code is the answer.
            child.stdin?.on('error', () => undefined);
            child.stdin?.end(input);
        });
    }

    /**
     * Disable hooks/config-driven execution even in local mode; hosted mode adds the worker boundary.
     *
     * `filter.<driver>.clean/smudge/process` deliberately stay enabled. They are what Git LFS (and
     * similar drivers) run: with them off, `git add -A` from a review commit would store the real
     * binaries in Git instead of LFS pointers, and worktree diffs would compare a pointer with the
     * file. They cannot be disabled generically anyway (`-c` needs each driver name). The commands
     * they run come from the tenant's own repository config and, in hosted mode, execute inside
     * that tenant's worker (`gitInTenant`), never as the shared backend uid.
     */
    protected hardenedGitArgs(args: readonly string[]): string[] {
        return ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.pager=cat', ...args];
    }

    /** Run git inside the authenticated tenant worker, never as the shared backend uid. */
    protected async gitInTenant(root: string, args: readonly string[], input?: string, extraEnv?: NodeJS.ProcessEnv, timeoutMs: number = GIT_OPERATION_TIMEOUT_MS, signal?: AbortSignal): Promise<string> {
        signal?.throwIfAborted();
        if (!this.tenantProcess) {
            throw new Error('Hosted git execution is unavailable: the tenant worker is not bound.');
        }
        const baseEnv: NodeJS.ProcessEnv = {
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
        };
        for (const key of ['PATH', 'DOCKER_HOST', 'LANG', 'LC_ALL']) {
            const value = process.env[key];
            if (value) {
                baseEnv[key] = value;
            }
        }
        const child = await this.tenantProcess.spawnArgvPreparedAsync('git', args, {
            cwd: root,
            env: this.tenantProcess.resolveProcessEnv(root, { ...baseEnv, ...extraEnv }),
            stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
            detached: true,
            shortLived: true,
        });
        return this.collectTenantOutput(child, timeoutMs, { input, signal });
    }

    /** Count both pipes before decoding, including the ignored stdout of cp/rm. Wait for close before index cleanup. */
    protected collectTenantOutput(
        child: ChildProcess, timeoutMs: number, options: { helper?: string; input?: string; signal?: AbortSignal }
    ): Promise<string> {
        const { helper, input, signal } = options;
        return new Promise((resolve, reject) => {
            const text = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
            let stdout = '';
            let stderr = '';
            let outputBytes = 0;
            let settled = false;
            let stopping: Error | undefined;
            let grace: ReturnType<typeof setTimeout> | undefined;
            let force: ReturnType<typeof setTimeout> | undefined;
            const complete = (error?: Error): void => {
                if (settled) {
                    return;
                }
                settled = true;
                signal?.removeEventListener('abort', onTimeout);
                clearTimeout(timeout);
                clearTimeout(grace);
                clearTimeout(force);
                const failure = stopping ?? error;
                if (failure) {
                    reject(failure);
                } else {
                    resolve(stdout);
                }
            };
            const stop = (error: Error): void => {
                if (settled || stopping) {
                    return;
                }
                stopping = error;
                // A descendant can hold a pipe open after the process group has exited.
                grace = setTimeout(() => {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                    child.stdin?.destroy();
                    complete();
                }, GIT_KILL_GRACE_MS);
                if (child.pid === undefined) {
                    // No local process: the exec server of the sandbox ends the whole remote tree.
                    signalProcessGroup(child, 'SIGKILL');
                    return;
                }
                // Once the command itself has ended, what it started gets no more time: it may ignore the request for ever.
                const end = (): void => {
                    clearTimeout(force);
                    signalProcessGroup(child, 'SIGKILL');
                };
                if (typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
                    end();
                    return;
                }
                child.once('exit', end);
                signalProcessGroup(child, 'SIGTERM');
                force = setTimeout(end, GIT_TERMINATE_GRACE_MS);
            };
            const onTimeout = (): void => stop(new Error(
                `${helper ?? 'Git operation'} timed out after ${Math.ceil(timeoutMs / 1000)} seconds.`));
            const timeout = setTimeout(onTimeout, timeoutMs);
            const collect = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
                if (settled || stopping) {
                    return;
                }
                outputBytes += chunk.byteLength;
                if (outputBytes > GIT_MAX_BUFFER) {
                    stop(new Error(`${helper ?? 'Git'} output exceeded ${GIT_MAX_BUFFER} bytes.`));
                } else if (target === 'stderr') {
                    stderr += text.stderr.write(chunk);
                    if (helper) {
                        stderr = stderr.slice(-2000);
                    }
                } else if (!helper) {
                    stdout += text.stdout.write(chunk);
                }
            };
            child.stdout?.on('data', chunk => collect('stdout', chunk));
            child.stderr?.on('data', chunk => collect('stderr', chunk));
            child.on('error', complete);
            child.on('close', code => {
                stdout += text.stdout.end();
                stderr += text.stderr.end();
                if (code === 0 || stopping) {
                    complete();
                } else if (helper) {
                    complete(new Error(`${helper} failed (${code}): ${stderr.trim()}`));
                } else {
                    complete(Object.assign(new Error(stderr.trim() || `git exited with status ${code}`), { stdout, stderr }));
                }
            });
            // The snapshot deadline may have expired while waiting for the tenant executor to return the child.
            if (signal?.aborted) {
                onTimeout();
            } else {
                signal?.addEventListener('abort', onTimeout, { once: true });
                if (input !== undefined) {
                    // As in gitStdin: an early exit of git surfaces as its exit code, not as an unhandled EPIPE.
                    child.stdin?.on('error', () => undefined);
                    child.stdin?.end(input);
                }
            }
        });
    }

    /** Stage or discard a single hunk by index, from the authoritative unstaged diff of the file. */
    protected async applyFileHunk(
        root: string,
        file: string,
        hunkIndex: number,
        mode: 'stage' | 'discard',
        hunkChanges?: readonly string[],
        hunkLines?: readonly string[],
    ): Promise<boolean> {
        // Working-tree-vs-index diff for the file; -U3 keeps enough context for a clean apply.
        const diffText = await this.git(root, ['diff', ...PATCH_SAFETY_FLAGS, '-U3', '--', file]);
        // A hunk identified by its content (the chat's per-hunk review) is located in this diff: its index in the
        // HEAD-vs-working-tree diff the UI showed can differ once something is staged; ambiguous matches refuse.
        const resolvedIndex = hunkChanges ? findGitHunkIndexByChanges(diffText, hunkChanges, hunkLines) : hunkIndex;
        if (resolvedIndex < 0 && hunkChanges && mode === 'discard' && !diffText.trim()) {
            return this.discardUntrackedFileHunk(root, file, hunkChanges);
        }
        const patch = buildSingleHunkPatch(diffText, resolvedIndex);
        if (!patch) {
            return false;
        }
        // Stage: apply the hunk to the index. Discard: reverse-apply it to the working tree.
        // --recount lets git fix up line numbers so a slightly stale hunk index still applies.
        const args = mode === 'stage'
            ? ['apply', '--cached', '--recount', '-']
            : ['apply', '--reverse', '--recount', '-'];
        await this.gitStdin(root, args, patch);
        return true;
    }

    /**
     * Rejecting the hunk of a new untracked file (shown against /dev/null: one hunk, the whole file) removes the file,
     * but only when the request's changed lines are exactly that whole-file hunk. The turn's checkpoint keeps it
     * recoverable (rewind).
     */
    protected async discardUntrackedFileHunk(root: string, file: string, hunkChanges: readonly string[]): Promise<boolean> {
        const state = await this.readFileDiffState(root, file);
        if (!state?.untracked) {
            return false;
        }
        const hunks = parseGitPatchHunks(await this.computeFileDiff(root, file, state));
        const changes = hunks.length === 1 ? hunks[0].changes : [];
        if (changes.length === 0 || changes.length !== hunkChanges.length || !changes.every((line, i) => line === hunkChanges[i])) {
            return false;
        }
        await this.git(root, ['clean', '-f', '-q', '--', file]);
        return true;
    }

    protected async handleStageHunk(req: Request, res: Response): Promise<void> {
        return this.handleHunkAction(req, res, 'stage');
    }

    protected async handleDiscardHunk(req: Request, res: Response): Promise<void> {
        return this.handleHunkAction(req, res, 'discard');
    }

    protected async handleHunkAction(req: Request, res: Response, mode: 'stage' | 'discard'): Promise<void> {
        const root = await this.resolveRepositoryBody(req, res);
        if (!root) {
            return;
        }
        const file = this.sanitizeRelativePath(req.body?.file);
        const hunkChanges = this.parseHunkChanges(req.body?.hunkChanges);
        const hunkLines = hunkChanges ? this.parseHunkLines(req.body?.hunkLines) : undefined;
        const hunkIndex = hunkChanges ? 0 : Number(req.body?.hunkIndex);
        if (!file || !Number.isInteger(hunkIndex) || hunkIndex < 0) {
            res.status(400).json({ error: 'Missing or invalid "file"/"hunkIndex" in request body.' });
            return;
        }
        try {
            let applied: boolean;
            try {
                applied = await this.applyFileHunk(root, file, hunkIndex, mode, hunkChanges, hunkLines);
            } finally {
                if (mode === 'discard') {
                    this.invalidateTaskSnapshot(root);
                }
            }
            if (!applied) {
                res.status(409).json({ error: 'Hunk no longer exists — the file changed. Refresh the diff.' });
                return;
            }
            res.json({ ok: true });
        } catch (error) {
            res.status(500).json({ error: this.errorMessage(error) });
        }
    }

    /** `hunkChanges`: the hunk's `+`/`-` lines (≤ 5000 lines of ≤ 10k chars), or `undefined` when absent or malformed. */
    protected parseHunkChanges(value: unknown): string[] | undefined {
        if (!Array.isArray(value) || value.length === 0 || value.length > 5000) {
            return undefined;
        }
        if (!value.every(line => typeof line === 'string' && line.length <= 10_000 && (line.startsWith('+') || line.startsWith('-')))) {
            return undefined;
        }
        return value as string[];
    }

    /** `hunkLines`: every line of the hunk with its ` `/`+`/`-` prefix (same bounds as `hunkChanges`), or `undefined`. */
    protected parseHunkLines(value: unknown): string[] | undefined {
        if (!Array.isArray(value) || value.length === 0 || value.length > 10_000) {
            return undefined;
        }
        if (!value.every(line => typeof line === 'string' && line.length <= 10_000 && /^[ +-]/.test(line))) {
            return undefined;
        }
        return value as string[];
    }

    /** Parse single `file` or batch `files` from a stage/discard body, validating every path upfront. */
    protected parseRequestFiles(body: unknown): string[] | undefined {
        const record = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
        if (!record) {
            return undefined;
        }
        if (record.files !== undefined) {
            if (record.file !== undefined || !Array.isArray(record.files)) {
                return undefined;
            }
            const files: string[] = [];
            const seen = new Set<string>();
            for (const item of record.files) {
                const sanitized = this.sanitizeRelativePath(item);
                if (!sanitized) {
                    return undefined;
                }
                if (!seen.has(sanitized)) {
                    seen.add(sanitized);
                    files.push(sanitized);
                }
            }
            return files;
        }
        const file = this.sanitizeRelativePath(record.file);
        return file ? [file] : undefined;
    }

    /**
     * The symbolic links among the parent directories of `files` (a symlink leaf is not a parent). Each path is
     * looked at with `lstat`, and a path below a link is never looked at: it is not reached through the link.
     */
    protected async symlinkParents(root: string, files: readonly string[]): Promise<string[]> {
        const isLink = new Map<string, boolean>();
        const links: string[] = [];
        for (const file of files) {
            const segments = file.split('/');
            let current = '';
            for (let index = 0; index < segments.length - 1; index++) {
                const segment = segments[index];
                if (!segment || segment === '.') {
                    continue;
                }
                current = current ? `${current}/${segment}` : segment;
                let link = isLink.get(current);
                if (link === undefined) {
                    try {
                        link = (await fs.promises.lstat(path.join(root, current))).isSymbolicLink();
                    } catch {
                        // Missing or unreadable directory (e.g. deleted dir or tenant-owned); git enforces its own boundary too.
                        link = false;
                    }
                    isLink.set(current, link);
                }
                if (link) {
                    if (!links.includes(current)) {
                        links.push(current);
                    }
                    break;
                }
            }
        }
        return links;
    }

    /** True when a parent of one of `files` is a symbolic link that the request does not name itself. */
    protected async hasUnrequestedSymlinkParent(root: string, files: readonly string[]): Promise<boolean> {
        const requested = new Set(files);
        return (await this.symlinkParents(root, files)).some(link => !requested.has(link));
    }

    /** Reject absolute paths, `.git` metadata paths, and parent-directory traversal so git stays inside the repo. */
    protected sanitizeRelativePath(value: unknown): string | undefined {
        if (typeof value !== 'string' || !value || value.includes('\0')) {
            return undefined;
        }
        const normalized = value.replace(/\\/g, '/');
        if (path.isAbsolute(normalized) || path.win32.isAbsolute(normalized)) {
            return undefined;
        }
        const segments = normalized.split('/');
        if (segments.some(segment => segment === '..' || segment.toLowerCase() === '.git')
            || segments.every(segment => segment === '' || segment === '.')) {
            return undefined;
        }
        return normalized;
    }

    protected isExistingDirectory(target: string): boolean {
        try {
            return fs.statSync(target).isDirectory();
        } catch {
            return false;
        }
    }

    protected errorMessage(error: unknown): string {
        if (error && typeof error === 'object') {
            const stderr = (error as { stderr?: string }).stderr;
            if (typeof stderr === 'string' && stderr.trim()) {
                return stderr.trim().split('\n').find(line => line.trim())?.trim() ?? stderr.trim();
            }
        }
        return error instanceof Error ? error.message : String(error);
    }
}
