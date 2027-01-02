// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** HTTP base path for the git review endpoints. */
export const QAAP_GIT_REVIEW_API_PATH = '/qaap/api/git-review';

/**
 * `POST`: the signed-in user pushes the current branch of a repository root they own (sealed backend push, the
 * GitHub token never leaves the server) and opens a pull request into the default branch. Served by
 * `QaapAgentGitEndpoint` (qaap-cloud-workspace), which shares the push and PR code with the agent `qaaq-git` CLI
 * and can link the pull request to the conversation.
 */
export const QAAP_GIT_PUSH_PULL_REQUEST_API_PATH = `${QAAP_GIT_REVIEW_API_PATH}/push-pull-request`;

/** Body of {@link QAAP_GIT_PUSH_PULL_REQUEST_API_PATH}. */
export interface QaapGitPushPullRequestRequest {
    /** Absolute repository root (the task's worktree when isolated). */
    readonly root: string;
    /** Conversation to record the pull request on (`linkedPullRequest`). */
    readonly conversationId?: string;
    /** Pull request body; defaults to the last commit's body. The title is always the last commit's subject. */
    readonly body?: string;
    /** Open the pull request as a draft. Only `true` counts; an open pull request of the branch is reused as it is. */
    readonly draft?: boolean;
}

/** Response of {@link QAAP_GIT_PUSH_PULL_REQUEST_API_PATH}. */
export interface QaapGitPushPullRequestResponse {
    readonly ok: true;
    readonly owner: string;
    readonly repo: string;
    readonly branch: string;
    readonly base: string;
    readonly number: number;
    readonly url: string;
    readonly title: string;
    /** `true` when the branch already had an open pull request (it was pushed, and that one is returned). */
    readonly existing?: boolean;
    /** `true` only when the returned pull request is a draft. */
    readonly draft?: boolean;
}

/**
 * `POST {root}`: pushes the current branch of `root` to its remote with upstream set, through the same push as "Commit &
 * Push" (local git credentials on the desktop, the sealed hosted push on qaaq.dev). Never forces; nothing is committed.
 */
export const QAAP_GIT_PUSH_BRANCH_API_PATH = `${QAAP_GIT_REVIEW_API_PATH}/push-branch`;

/** Why {@link QAAP_GIT_PUSH_BRANCH_API_PATH} failed, for a next step the user can take. */
export type QaapGitPushBranchErrorCode = 'no-remote' | 'detached' | 'auth' | 'non-fast-forward' | 'rejected' | 'failed';

/** Response of {@link QAAP_GIT_PUSH_BRANCH_API_PATH}. */
export interface QaapGitPushBranchResponse {
    readonly ok: true;
    readonly branch: string;
    readonly pushedTo?: QaapGitPushDestination;
}

/** Error body of {@link QAAP_GIT_PUSH_BRANCH_API_PATH}. */
export interface QaapGitPushBranchErrorBody {
    readonly error: string;
    readonly code: QaapGitPushBranchErrorCode;
}

/** Classifies `git push` stderr (`auth` / `non-fast-forward` / `rejected`), `failed` otherwise. */
export function classifyQaapGitPushFailure(stderr: string): QaapGitPushBranchErrorCode {
    const text = stderr.toLowerCase();
    if (/authentication failed|could not read username|permission denied|403|repository not found|terminal prompts disabled|invalid username or password/.test(text)) {
        return 'auth';
    }
    if (/non-fast-forward|fetch first|\[rejected\].*\(behind|updates were rejected because the (tip|remote)/.test(text)) {
        return 'non-fast-forward';
    }
    if (/\[rejected\]|\[remote rejected\]|protected branch|pre-receive hook declined/.test(text)) {
        return 'rejected';
    }
    return 'failed';
}

/** A single file with working-tree changes. */
export interface QaapGitChangedFile {
    /** Repository-relative POSIX path. */
    path: string;
    /** Previous repository-relative path for a rename/copy. */
    oldPath?: string;
    /** Single-letter git status (M, A, D, R, U/?). */
    status: string;
    /** Added lines across the diff. */
    adds: number;
    /** Removed lines across the diff. */
    dels: number;
    /** True when the file's changes are fully staged. */
    staged: boolean;
}

/** Whether the current branch has committed work worth opening a pull request for. */
export interface QaapGitPrReadiness {
    /** True when on a non-default branch that is ahead of the default branch by ≥1 commit. */
    canCreatePr: boolean;
    /** Commits on HEAD not reachable from the default branch. */
    aheadCount: number;
    /** Set once the current branch has been pushed: its name and the commits on HEAD that GitHub does not have yet. */
    pushed?: { readonly branch: string; readonly unpushedCount: number };
    /** Resolved default branch (e.g. `main`), when known. */
    defaultBranch?: string;
}

/** Git author identity used by the final approve/commit action. */
export interface QaapGitIdentity {
    readonly configured: boolean;
    readonly name?: string;
    readonly email?: string;
}

/**
 * Extract a single hunk from a one-file `git diff` into a standalone, appliable patch (the file
 * header + only the selected `@@` hunk). Returns undefined when the diff has no such hunk. Built from
 * authoritative `git diff` output — never from a reconstructed structure — so the result always
 * round-trips through `git apply`. `git apply --recount` absorbs any line-count drift.
 */
/**
 * The path the git review endpoints expect (relative to the repository `root`) for a path an agent tool reported:
 * an absolute path inside `root` loses the `root/` prefix; a relative path is kept. Separators become `/`.
 * Returns undefined for an absolute path outside `root` (the endpoints would reject it anyway).
 */
export function toGitReviewRepoRelativePath(root: string, file: string): string | undefined {
    const normalize = (value: string): string => value.trim().replace(/\\/g, '/');
    const cleanFile = normalize(file);
    const isAbsolute = cleanFile.startsWith('/') || /^[a-zA-Z]:\//.test(cleanFile);
    if (!isAbsolute) {
        return cleanFile.replace(/^\.\//, '') || undefined;
    }
    const cleanRoot = normalize(root).replace(/\/+$/, '');
    const windows = /^[a-zA-Z]:\//.test(cleanRoot);
    const fileKey = windows ? cleanFile.toLowerCase() : cleanFile;
    const rootKey = windows ? cleanRoot.toLowerCase() : cleanRoot;
    if (!cleanRoot || !fileKey.startsWith(`${rootKey}/`)) {
        return undefined;
    }
    return cleanFile.slice(cleanRoot.length + 1) || undefined;
}

/** The `+` / `-` lines of a hunk, in order (context lines and the `@@` numbers left out). */
export function gitHunkChangeLines(hunk: Pick<QaapGitHunk, 'lines'>): string[] {
    return hunk.lines
        .filter(line => line.type !== 'ctx')
        .map(line => `${line.type === 'add' ? '+' : '-'}${line.text}`);
}

/** Every line of a hunk with its patch prefix (` ` context, `+`, `-`): disambiguates hunks with equal changes. */
export function gitHunkPatchLines(hunk: Pick<QaapGitHunk, 'lines'>): string[] {
    return hunk.lines.map(line => `${line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}${line.text}`);
}

interface ParsedPatchHunk {
    readonly changes: string[];
    readonly lines: string[];
}

/** Hunks of a one-file patch: changed lines and all lines (file headers sit before the first `@@`). */
export function parseGitPatchHunks(diffText: string): ParsedPatchHunk[] {
    const hunks: ParsedPatchHunk[] = [];
    let current: ParsedPatchHunk | undefined;
    for (const line of diffText.split('\n')) {
        if (line.startsWith('@@')) {
            current = { changes: [], lines: [] };
            hunks.push(current);
            continue;
        }
        if (!current) {
            continue;
        }
        // Inside a hunk every `+` / `-` line is content, even `+++i;` or a deleted `---` separator.
        if (line.startsWith('+') || line.startsWith('-')) {
            current.changes.push(line);
            current.lines.push(line);
        } else if (line.startsWith(' ')) {
            current.lines.push(line);
        }
    }
    return hunks;
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);

/**
 * Index of the hunk in `diffText` whose changed lines are exactly `changes` (see {@link gitHunkChangeLines}), or
 * `-1`. Hunk indexes differ between diffs (HEAD vs working tree in the review UI, index vs working tree for
 * `git apply`), so a hunk picked in the UI is located by content in the diff the action applies to. When several
 * hunks have the same changes, `patchLines` (with context, see {@link gitHunkPatchLines}) must single one out;
 * an ambiguous match answers `-1` rather than touching another location.
 */
export function findGitHunkIndexByChanges(diffText: string, changes: readonly string[], patchLines?: readonly string[]): number {
    if (changes.length === 0) {
        return -1;
    }
    const hunks = parseGitPatchHunks(diffText);
    const candidates = hunks.map((hunk, index) => ({ hunk, index })).filter(({ hunk }) => sameLines(hunk.changes, changes));
    if (candidates.length === 1) {
        return candidates[0].index;
    }
    if (candidates.length > 1 && patchLines) {
        const exact = candidates.filter(({ hunk }) => sameLines(hunk.lines, patchLines));
        return exact.length === 1 ? exact[0].index : -1;
    }
    return -1;
}

export function buildSingleHunkPatch(diffText: string, hunkIndex: number): string | undefined {
    if (hunkIndex < 0) {
        return undefined;
    }
    const lines = diffText.split('\n');
    const firstHunk = lines.findIndex(line => line.startsWith('@@'));
    if (firstHunk < 0) {
        return undefined;
    }
    const header = lines.slice(0, firstHunk);
    const hunks: string[][] = [];
    let current: string[] | undefined;
    for (const line of lines.slice(firstHunk)) {
        if (line.startsWith('@@')) {
            current = [line];
            hunks.push(current);
        } else if (current) {
            current.push(line);
        }
    }
    const hunk = hunks[hunkIndex];
    if (!hunk) {
        return undefined;
    }
    // Drop trailing empty lines the split may have introduced, then end with a single newline.
    const body = [...header, ...hunk];
    while (body.length > 0 && body[body.length - 1] === '') {
        body.pop();
    }
    return `${body.join('\n')}\n`;
}

/** Decide whether the Changes view should surface a "Create PR" action, from resolved git state. */
export function computePrReadiness(
    currentBranch: string | undefined,
    defaultBranch: string | undefined,
    aheadCount: number,
): QaapGitPrReadiness {
    const onDefaultBranch = !!currentBranch && !!defaultBranch && currentBranch === defaultBranch;
    const canCreatePr = !!currentBranch && !!defaultBranch && !onDefaultBranch && aheadCount > 0;
    return { canCreatePr, aheadCount, defaultBranch };
}

export interface QaapGitChangesResponse {
    /** Absolute fs path of the repository root that was inspected. */
    root: string;
    /** Current branch name (`git rev-parse --abbrev-ref HEAD`), when available. */
    branch?: string;
    files: QaapGitChangedFile[];
    /** Present when git state could be read: whether a PR can be opened for the current branch. */
    prReadiness?: QaapGitPrReadiness;
    /** Whether the repository has a usable commit author identity. */
    gitIdentity?: QaapGitIdentity;
}

export interface QaapGitHistoryCommit {
    hash: string;
    shortHash: string;
    subject: string;
    authorName: string;
    authorEmail?: string;
    authoredAt: string;
    refs: string[];
}

export interface QaapGitHistoryResponse {
    root: string;
    branch?: string;
    commits: QaapGitHistoryCommit[];
}

export interface QaapGitBranchesResponse {
    root: string;
    current?: string;
    branches: string[];
}

export type QaapGitHunkLineType = 'ctx' | 'add' | 'del';

export interface QaapGitHunkLine {
    type: QaapGitHunkLineType;
    /** Line number in the original file (undefined for added lines). */
    oldNumber?: number;
    /** Line number in the new file (undefined for removed lines). */
    newNumber?: number;
    text: string;
}

export interface QaapGitHunk {
    /** The raw `@@ ... @@` header. */
    header: string;
    lines: QaapGitHunkLine[];
}

export interface QaapGitFileDiffResponse {
    path: string;
    binary: boolean;
    /** Distinguishes genuine metadata-only changes from missing/failed patch data. */
    kind: 'text' | 'binary' | 'metadata';
    hunks: QaapGitHunk[];
}

/** Detect Git's binary patch markers without mistaking matching source-code text for metadata. */
export function isBinaryGitPatch(patch: string): boolean {
    return /^Binary files .+ differ$/m.test(patch) || /^GIT binary patch$/m.test(patch);
}

/** Context for AI commit-message generation: changed files plus a truncated combined diff. */
export interface QaapGitCommitContextResponse {
    root: string;
    branch?: string;
    files: QaapGitChangedFile[];
    /** Combined unified diff (staged + unstaged), truncated server-side to fit an LLM prompt. */
    diff: string;
    truncated: boolean;
}

/** Where a commit workflow pushed: `owner/repo` on GitHub and the branch, shown to the user. */
export interface QaapGitPushDestination {
    /** `owner/repo` for a hosted push to GitHub; the remote name for a plain local push. */
    readonly repository: string;
    readonly branch: string;
    /** Full remote URL when known (hosted pushes always set it). */
    readonly url?: string;
}

export type QaapGitCommitWorkflowAction =
    | 'create-branch-commit'
    | 'create-branch-commit-push'
    | 'commit-push'
    | 'commit'
    | 'commit-create-pr';

/** Parse the body of a `git diff` unified patch into structured hunks. */
export function parseUnifiedDiff(patch: string): QaapGitHunk[] {
    const hunks: QaapGitHunk[] = [];
    let current: QaapGitHunk | undefined;
    let oldNumber = 0;
    let newNumber = 0;
    for (const line of patch.split('\n')) {
        if (line.startsWith('@@')) {
            const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
            oldNumber = match ? Number(match[1]) : 0;
            newNumber = match ? Number(match[2]) : 0;
            current = { header: line, lines: [] };
            hunks.push(current);
            continue;
        }
        if (!current) {
            continue;
        }
        if (line.startsWith('+')) {
            current.lines.push({ type: 'add', newNumber: newNumber++, text: line.slice(1) });
        } else if (line.startsWith('-')) {
            current.lines.push({ type: 'del', oldNumber: oldNumber++, text: line.slice(1) });
        } else if (line.startsWith('\\')) {
            // "\ No newline at end of file" — skip.
        } else {
            current.lines.push({ type: 'ctx', oldNumber: oldNumber++, newNumber: newNumber++, text: line.slice(1) });
        }
    }
    return hunks;
}

/**
 * Pull `{ error }` out of a git-review HTTP body, or return trimmed plain text.
 * Used so UI sheets never dump raw JSON into the composer.
 */
export function readQaapGitReviewErrorBody(text: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(trimmed) as { error?: unknown };
        if (typeof parsed?.error === 'string' && parsed.error.trim()) {
            return parsed.error.trim();
        }
    } catch {
        /* plain text */
    }
    return trimmed;
}

/** True when the backend rejected the repository root path. */
export function isQaapGitReviewMissingRootError(message: string | undefined): boolean {
    return !!message && message.includes('Missing or invalid') && message.includes('root');
}

/** True when the path exists but is not a git work tree. */
export function isQaapGitReviewNotRepoError(message: string | undefined): boolean {
    return !!message && message.includes('not a git repository');
}
