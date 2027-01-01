// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    QAAP_HANDOFF_CONVERSATION_ID_PATTERN,
    QAAP_HANDOFF_MAX_BUNDLE_BYTES,
    QAAP_HANDOFF_MAX_FILE_BYTES,
    type QaapHandoffErrorCode,
    type QaapHandoffManifest,
    type QaapHandoffReturnManifest,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { assertTemporaryIndexFile, resolveTemporaryIndexDir, snapshotWorktreeTree, type QaapTreeSnapshotFileOps } from './qaap-git-tree-diff';

/**
 * Desktop ↔ cloud handoff, step 2 (`doc/qaap-cloud-handoff.md`): the git half of moving a conversation. A snapshot is a
 * commit S whose parent is HEAD and whose tree is the working tree (tracked and untracked, `.gitignore` honoured) minus a
 * deny-list of secrets and minus files above {@link QAAP_HANDOFF_MAX_FILE_BYTES}; the bundle carries `S --not P`, where P
 * is the newest ancestor of HEAD known to exist on the GitHub remote. The receiving side fetches P from the remote when
 * missing, fetches the bundle into `refs/qaap/handoff/<id>/*` only (`transfer.fsckObjects`, no hooks), and materializes S
 * in a task worktree with the changes left uncommitted, as they were.
 *
 * Every git call goes through a {@link QaapHandoffGit} seam, so the tenant backend can run them as the tenant uid.
 * Bundles never touch the disk: `git bundle create -` writes them to stdout and the receiver feeds the pack to
 * `git index-pack --stdin`, because a tenant backend (root without CAP_DAC_OVERRIDE) cannot write into a git
 * directory that belongs to the tenant uid.
 */

export interface QaapHandoffGitResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    /** The exact stdout bytes, when {@link QaapHandoffGitOptions.binaryStdout} was set. */
    readonly stdoutBuffer?: Buffer;
}

export interface QaapHandoffGitOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly input?: string | Buffer;
    /** Keep stdout as bytes (`git bundle create -`); implementations allow at least {@link QAAP_HANDOFF_MAX_BUNDLE_BYTES} + 1 MB. */
    readonly binaryStdout?: boolean;
}

/** Runs `git <args>` in `cwd`; never rejects (a spawn failure is `status: null`). Implementations disable hooks. */
export type QaapHandoffGit = (cwd: string, args: string[], options?: QaapHandoffGitOptions) => Promise<QaapHandoffGitResult>;

/** A refusal with a stable code (the HTTP layers send `{ error: code, message }`). */
/** Extra, typed details of a {@link QaapHandoffError} (sent to the client with the code). */
export interface QaapHandoffErrorDetails {
    readonly paths?: readonly string[];
    /** `bundle_too_large` for single files: each oversized path with its size. */
    readonly files?: ReadonlyArray<{ readonly path: string; readonly bytes: number }>;
    /** The per-file cap those files exceed. */
    readonly limitBytes?: number;
}

export class QaapHandoffError extends Error {
    constructor(readonly code: QaapHandoffErrorCode, message: string, readonly details: QaapHandoffErrorDetails = {}) {
        super(message);
        this.name = 'QaapHandoffError';
    }
}

/** Plain local git (desktop, dev): hooks and fsmonitor off, no pager, never prompts. */
export const qaapLocalHandoffGit: QaapHandoffGit = (cwd, args, options = {}) => new Promise(resolve => {
    const child = execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...options.env },
        maxBuffer: QAAP_HANDOFF_MAX_BUNDLE_BYTES + 16 * 1024 * 1024,
        timeout: options.timeoutMs ?? 120_000,
        windowsHide: true,
        encoding: 'buffer',
    }, (error, stdout, stderr) => {
        const code = (error as { code?: unknown } | null)?.code;
        // eslint-disable-next-line no-null/no-null
        const status = error ? (typeof code === 'number' ? code : null) : 0;
        const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''));
        resolve({
            status,
            stdout: options.binaryStdout ? '' : bytes.toString('utf8'),
            stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
            ...(options.binaryStdout ? { stdoutBuffer: bytes } : {}),
        });
    });
    if (options.input !== undefined) {
        // git may exit (or fail) before reading all of its input: the write then fails with EPIPE, which would be an
        // uncaught error (it surfaced in an unrelated spec on CI). The exit status above already reports the outcome.
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(options.input);
    }
});

/**
 * Changed paths never uploaded (the agreed deny-list): environment files, keys and certificates, SSH keys, package
 * manager and netrc credentials, AWS config, and Qaap's own attachment folder. Matched per path segment / basename.
 */
export const QAAP_HANDOFF_DENY_LIST: readonly string[] = [
    '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.keystore', 'id_*', 'secring.gpg',
    '.npmrc', '.netrc', '.git-credentials', '.pypirc', '.yarnrc.yml', '.pgpass', 'credentials*',
    '*.tfvars', '*.tfvars.json', '*.tfstate', '*.tfstate.backup',
    '.aws/**', '.docker/config.json', '.kube/config', '.qaap-attachments/**',
];

const DENIED_DIRECTORIES = new Set(['.aws', '.qaap-attachments']);
const DENIED_NAMES = new Set(['.npmrc', '.netrc', '.git-credentials', '.pypirc', '.yarnrc.yml', '.pgpass', 'secring.gpg']);
const DENIED_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.ppk', '.jks', '.keystore', '.tfvars', '.tfvars.json', '.tfstate', '.tfstate.backup'];
/** Files denied only inside a given directory: `<dir>/<name>`. */
const DENIED_NESTED = new Set(['.docker/config.json', '.kube/config']);

/** True when a repository-relative path (forward slashes) falls under {@link QAAP_HANDOFF_DENY_LIST}. */
export function isQaapHandoffDeniedPath(relativePath: string): boolean {
    const segments = relativePath.split('/').filter(Boolean);
    if (segments.length === 0) {
        return false;
    }
    if (segments.slice(0, -1).some(segment => DENIED_DIRECTORIES.has(segment.toLowerCase()))) {
        return true;
    }
    const base = segments[segments.length - 1];
    const lower = base.toLowerCase();
    const parent = segments.length > 1 ? segments[segments.length - 2].toLowerCase() : '';
    return lower.startsWith('.env')
        || DENIED_EXTENSIONS.some(extension => lower.endsWith(extension))
        || base.startsWith('id_')
        || DENIED_NAMES.has(lower)
        || lower.startsWith('credentials')
        || DENIED_NESTED.has(`${parent}/${lower}`);
}

/**
 * The refs a handoff keeps per conversation: `out` (S, sender), `in` (S, receiver), `return` (C), `mirror` (S of the
 * newest mirror the receiver stored without taking the lease, `doc/qaap-auto-cloud-handoff.md`), `suspended` (desktop: a
 * snapshot of the local tree taken when the computer went to sleep mid-turn; the backup of what the cloud result replaces).
 */
export function qaapHandoffRef(conversationId: string, name: 'out' | 'in' | 'return' | 'mirror' | 'suspended'): string {
    assertConversationId(conversationId);
    return `refs/qaap/handoff/${conversationId}/${name}`;
}

function assertConversationId(conversationId: string): void {
    if (!QAAP_HANDOFF_CONVERSATION_ID_PATTERN.test(conversationId)) {
        throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/invalidConversationId', 'Invalid conversation id.'));
    }
}

const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function assertSha(value: unknown, what: string): string {
    if (typeof value !== 'string' || !SHA_PATTERN.test(value)) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/invalidField', 'Invalid {0}.', what));
    }
    return value;
}

async function gitOk(git: QaapHandoffGit, cwd: string, args: string[], options?: QaapHandoffGitOptions): Promise<string> {
    const result = await git(cwd, args, options);
    if (result.status !== 0) {
        throw new Error(`git ${args[0]} failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
    }
    return result.stdout;
}

async function gitTry(git: QaapHandoffGit, cwd: string, args: string[], options?: QaapHandoffGitOptions): Promise<string | undefined> {
    const result = await git(cwd, args, options);
    return result.status === 0 ? result.stdout.trim() : undefined;
}

/** `github:owner/repo` from a GitHub remote URL (https, ssh or scp-like, with or without credentials and `.git`). */
export function parseQaapGithubRepoIdentity(remoteUrl: string): string | undefined {
    const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
        .exec(remoteUrl.trim());
    if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') {
        return undefined;
    }
    return `github:${match[1]}/${match[2]}`;
}

export interface QaapHandoffRemoteBase {
    readonly remote: string;
    readonly repoIdentity: string;
    readonly baseSha: string;
    /** Remote branch name (without `refs/heads/`). */
    readonly baseRef: string;
}

/**
 * P: the merge base of HEAD with its upstream branch, or else with the remote's default branch. Refuses
 * (`no_remote_base`) when neither exists and (`not_github_remote`) when the remote is not a GitHub repository.
 */
export async function resolveQaapHandoffRemoteBase(git: QaapHandoffGit, repoRoot: string): Promise<QaapHandoffRemoteBase> {
    const branch = await gitTry(git, repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const candidates: Array<{ remote: string; trackingRef: string; baseRef: string }> = [];
    if (branch) {
        const remote = await gitTry(git, repoRoot, ['config', '--get', `branch.${branch}.remote`]);
        const merge = await gitTry(git, repoRoot, ['config', '--get', `branch.${branch}.merge`]);
        const tracking = await gitTry(git, repoRoot, ['rev-parse', '--symbolic-full-name', '@{upstream}']);
        if (remote && remote !== '.' && merge?.startsWith('refs/heads/') && tracking?.startsWith('refs/remotes/')) {
            candidates.push({ remote, trackingRef: tracking, baseRef: merge.slice('refs/heads/'.length) });
        }
    }
    const remotes = (await gitTry(git, repoRoot, ['remote']))?.split(/\r?\n/).filter(Boolean) ?? [];
    const primary = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
    if (primary) {
        const head = await gitTry(git, repoRoot, ['symbolic-ref', '--quiet', `refs/remotes/${primary}/HEAD`]);
        const defaults = head ? [head] : [`refs/remotes/${primary}/main`, `refs/remotes/${primary}/master`];
        for (const trackingRef of defaults) {
            candidates.push({ remote: primary, trackingRef, baseRef: trackingRef.slice(`refs/remotes/${primary}/`.length) });
        }
    }
    for (const candidate of candidates) {
        const baseSha = await gitTry(git, repoRoot, ['merge-base', 'HEAD', candidate.trackingRef]);
        if (!baseSha || !SHA_PATTERN.test(baseSha)) {
            continue;
        }
        const url = await gitTry(git, repoRoot, ['remote', 'get-url', candidate.remote]);
        const repoIdentity = url ? parseQaapGithubRepoIdentity(url) : undefined;
        if (!repoIdentity) {
            throw new QaapHandoffError('not_github_remote', nls.localize('theia/qaap/handoff/onlyRepositoriesWithAGithub', 'Only repositories with a GitHub remote can move to the cloud.'));
        }
        return { remote: candidate.remote, repoIdentity, baseSha, baseRef: candidate.baseRef };
    }
    // No base on any candidate. Say what the user can act on: pushing the branch only helps a GitHub remote.
    if (remotes.length === 0) {
        throw new QaapHandoffError('no_remote', nls.localize('theia/qaap/handoff/noRemote',
            'This repository has no git remote. Connect it to a GitHub repository first.'));
    }
    if (primary) {
        const primaryUrl = await gitTry(git, repoRoot, ['remote', 'get-url', primary]);
        if (!primaryUrl || !parseQaapGithubRepoIdentity(primaryUrl)) {
            throw new QaapHandoffError('not_github_remote', nls.localize('theia/qaap/handoff/onlyRepositoriesWithAGithub', 'Only repositories with a GitHub remote can move to the cloud.'));
        }
    }
    throw new QaapHandoffError('no_remote_base', nls.localize('theia/qaap/handoff/thisBranchHasNoCommit', 'This branch has no commit in common with its GitHub remote. Push the branch (or fetch the remote) first.'));
}

export interface QaapHandoffSnapshotOptions {
    readonly maxFileBytes?: number;
    /**
     * "Move without these files": paths (repository-relative) left out of this upload. When set, the upload is a
     * working-tree snapshot on the pushed base instead of the unpushed commits (see {@link deriveQaapHandoffUploadWithout}).
     * Only the upload of a move honours it.
     */
    readonly omitPaths?: readonly string[];
    /** Removal of throwaway index files when git runs as another uid (see {@link snapshotWorktreeTree}). */
    readonly fileOps?: QaapTreeSnapshotFileOps;
    readonly now?: () => number;
}

export interface QaapHandoffSnapshotCommit {
    readonly snapshotSha: string;
    readonly headSha: string;
    readonly branch?: string;
    readonly excluded: readonly string[];
    readonly skipped: readonly string[];
    readonly changedFiles: number;
}

const EMPTY_TREE_INPUT = '';

/** Keep batched git arguments below Windows' command-line limit, including git's fixed argument overhead. */
const OMIT_PATHSPEC_BATCH_BYTES = 16 * 1024;
const OMIT_PATHSPEC_BATCH_COUNT = 64;

/**
 * Commit the working tree of `cwd` as a child of HEAD, through throwaway indexes (the real index is never touched):
 * the tree is {@link snapshotWorktreeTree}'s, then every changed path under the deny-list or above the size cap is put
 * back to its HEAD version (or dropped when HEAD does not have it).
 */
export async function createQaapHandoffSnapshotCommit(git: QaapHandoffGit, cwd: string, options: QaapHandoffSnapshotOptions = {}): Promise<QaapHandoffSnapshotCommit> {
    const maxFileBytes = options.maxFileBytes ?? QAAP_HANDOFF_MAX_FILE_BYTES;
    const headSha = (await gitTry(git, cwd, ['rev-parse', '--verify', 'HEAD^{commit}']));
    if (!headSha || !SHA_PATTERN.test(headSha)) {
        throw new QaapHandoffError('no_remote_base', nls.localize('theia/qaap/handoff/theRepositoryHasNoCommit', 'The repository has no commit yet.'));
    }
    const branch = await gitTry(git, cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || undefined;
    const indexDir = await resolveTemporaryIndexDir(cwd, (dir, args) => git(dir, [...args]));
    if (!indexDir) {
        throw new QaapHandoffError('snapshot_failed', nls.localize('theia/qaap/handoff/notAGitRepository', 'Not a git repository.'));
    }
    const seed = path.join(indexDir, 'index');
    const tree = await snapshotWorktreeTree(cwd, (dir, args, gitEnv, timeoutMs) => git(dir, args, { env: gitEnv, timeoutMs }), indexDir,
        fs.existsSync(seed) ? seed : undefined, options.fileOps);
    if (!tree) {
        throw new QaapHandoffError('snapshot_failed', nls.localize('theia/qaap/handoff/couldNotSnapshotTheWorking', 'Could not snapshot the working tree.'));
    }
    const filterIndex = path.join(indexDir, `qaap-handoff-${randomUUID()}.index`);
    const env = { GIT_INDEX_FILE: assertTemporaryIndexFile(filterIndex, cwd) };
    const remove = options.fileOps?.remove ?? (async (files: readonly string[]) => {
        await Promise.all(files.map(file => fs.promises.rm(file, { force: true }).catch(() => undefined)));
    });
    try {
        await gitOk(git, cwd, ['read-tree', tree], { env });
        const raw = await gitOk(git, cwd, ['diff-index', '--cached', '-z', '--no-renames', 'HEAD'], { env });
        const entries = parseDiffIndexZ(raw);
        const sizes = await blobSizes(git, cwd, entries.filter(entry => entry.status !== 'D' && entry.newMode !== '160000').map(entry => entry.newSha));
        const excluded: string[] = [];
        const skipped: string[] = [];
        const restore: string[] = [];
        for (const entry of entries) {
            if (entry.status === 'D') {
                continue;
            }
            const denied = isQaapHandoffDeniedPath(entry.path);
            const tooLarge = !denied && (sizes.get(entry.newSha) ?? 0) > maxFileBytes;
            if (!denied && !tooLarge) {
                continue;
            }
            (denied ? excluded : skipped).push(entry.path);
            const zero = '0'.repeat(entry.oldSha.length);
            restore.push(/^0+$/.test(entry.oldMode)
                ? `0 ${zero}\t${entry.path}\0`
                : `${entry.oldMode} ${entry.oldSha}\t${entry.path}\0`);
        }
        let finalTree = tree;
        if (restore.length > 0) {
            await gitOk(git, cwd, ['update-index', '-z', '--index-info'], { env, input: restore.join('') });
            finalTree = (await gitOk(git, cwd, ['write-tree'], { env })).trim();
        }
        const at = `${Math.floor((options.now?.() ?? Date.now()) / 1000)} +0000`;
        // Identity through `-c` (tenant git wrappers only forward a few environment variables); the dates through the
        // environment where it reaches git (a fixed date makes an unchanged return snapshot equal to S).
        const snapshotSha = (await gitOk(git, cwd, ['-c', 'user.name=Qaap', '-c', 'user.email=qaap@localhost', '-c', 'commit.gpgsign=false',
            'commit-tree', finalTree, '-p', headSha, '-m', 'qaap: handoff snapshot'], {
            env: { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
            input: EMPTY_TREE_INPUT,
        })).trim();
        assertSha(snapshotSha, 'snapshot commit');
        return { snapshotSha, headSha, branch, excluded, skipped, changedFiles: entries.length - excluded.length - skipped.length };
    } finally {
        await remove([filterIndex, `${filterIndex}.lock`]).catch(() => undefined);
    }
}

interface DiffIndexEntry {
    readonly oldMode: string;
    readonly newMode: string;
    readonly oldSha: string;
    readonly newSha: string;
    readonly status: string;
    readonly path: string;
}

/** `git diff-index -z` raw output: `:oldmode newmode oldsha newsha status\0path\0` (no renames). */
export function parseDiffIndexZ(output: string): DiffIndexEntry[] {
    const parts = output.split('\0');
    const entries: DiffIndexEntry[] = [];
    for (let index = 0; index + 1 < parts.length; index += 2) {
        const meta = parts[index];
        const file = parts[index + 1];
        const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(meta);
        if (!match || !file) {
            continue;
        }
        entries.push({ oldMode: match[1], newMode: match[2], oldSha: match[3], newSha: match[4], status: match[5], path: file });
    }
    return entries;
}

async function blobSizes(git: QaapHandoffGit, cwd: string, shas: readonly string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    const unique = [...new Set(shas)];
    if (unique.length === 0) {
        return sizes;
    }
    const out = await gitOk(git, cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { input: `${unique.join('\n')}\n` });
    for (const line of out.split(/\r?\n/)) {
        const [sha, size] = line.trim().split(' ');
        if (sha && size && /^\d+$/.test(size)) {
            sizes.set(sha, Number(size));
        }
    }
    return sizes;
}

/**
 * Memory bounds for the git processes that pack or index a handoff: one thread, a bounded delta window and base cache,
 * and files over 1 MB streamed instead of deltified. Without them a hostile pack could make `index-pack` hold many
 * large inflated bases at once (git's defaults scale with cores and allow 96 MB+ per thread).
 */
export const QAAP_HANDOFF_GIT_MEMORY_BOUNDS: readonly string[] = [
    '-c', 'pack.threads=1', '-c', 'pack.windowMemory=128m', '-c', 'pack.deltaCacheSize=64m',
    '-c', 'core.deltaBaseCacheLimit=64m', '-c', 'core.bigFileThreshold=1m',
];

/** Total inflated size of the objects a handoff may bring (the per-file cap is {@link QAAP_HANDOFF_MAX_FILE_BYTES}). */
export const QAAP_HANDOFF_MAX_INFLATED_BYTES = 500 * 1024 * 1024;

export interface QaapHandoffIntroducedBlob {
    readonly sha: string;
    readonly path: string;
    readonly size: number;
}

/** The blobs reachable from `tip` but not from `exclude` (what a bundle `tip --not exclude` carries), with their paths. */
export async function listQaapHandoffIntroducedBlobs(git: QaapHandoffGit, cwd: string, tip: string, exclude: string): Promise<QaapHandoffIntroducedBlob[]> {
    const named = await gitOk(git, cwd, ['rev-list', '--objects', tip, `^${exclude}`], { timeoutMs: 300_000 });
    const pathBySha = new Map<string, string>();
    for (const line of named.split(/\r?\n/)) {
        const space = line.indexOf(' ');
        if (space > 0) {
            pathBySha.set(line.slice(0, space), line.slice(space + 1));
        }
    }
    if (pathBySha.size === 0) {
        return [];
    }
    const out = await gitOk(git, cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        { input: `${[...pathBySha.keys()].join('\n')}\n`, timeoutMs: 300_000 });
    const blobs: QaapHandoffIntroducedBlob[] = [];
    for (const line of out.split(/\r?\n/)) {
        const [sha, type, size] = line.trim().split(' ');
        if (type === 'blob' && sha && /^\d+$/.test(size ?? '')) {
            blobs.push({ sha, path: pathBySha.get(sha) ?? '', size: Number(size) });
        }
    }
    return blobs;
}

/** Refuses (`bundle_too_large`) blobs above the per-file cap or a total above {@link QAAP_HANDOFF_MAX_INFLATED_BYTES}. */
export function assertQaapHandoffBlobSizes(blobs: readonly QaapHandoffIntroducedBlob[], maxFileBytes = QAAP_HANDOFF_MAX_FILE_BYTES,
    maxTotalBytes = QAAP_HANDOFF_MAX_INFLATED_BYTES): void {
    // One entry per path (its largest version: the same path can be oversized in several unpushed commits).
    const largest = new Map<string, number>();
    for (const blob of blobs) {
        if (blob.size > maxFileBytes) {
            const key = blob.path || blob.sha;
            largest.set(key, Math.max(largest.get(key) ?? 0, blob.size));
        }
    }
    if (largest.size > 0) {
        const files = [...largest].map(([filePath, bytes]) => ({ path: filePath, bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, 50);
        const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/fileTooLargeSized',
            'These files exceed the {0} MB per-file limit: {1}', String(Math.floor(maxFileBytes / 1024 / 1024)),
            files.slice(0, 10).map(file => `${file.path} (${mb(file.bytes)})`).join(', ')),
        { paths: files.map(file => file.path), files, limitBytes: maxFileBytes });
    }
    const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
    if (total > maxTotalBytes) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/inflatedTooLarge',
            'The changes to move add up to {0} MB; the limit is {1} MB.', String(Math.ceil(total / 1024 / 1024)), String(Math.floor(maxTotalBytes / 1024 / 1024))));
    }
}

/** `git bundle create - <ref> ^<exclude>` (to stdout); refuses a bundle above `maxBytes` (`bundle_too_large`). */
export async function writeQaapHandoffBundle(git: QaapHandoffGit, cwd: string, ref: string, exclude: string,
    maxBytes = QAAP_HANDOFF_MAX_BUNDLE_BYTES): Promise<Buffer> {
    // Nothing new (the return snapshot is the very commit the receiver holds): an empty body stands for "no bundle".
    const count = await gitTry(git, cwd, ['rev-list', '--count', ref, `^${exclude}`]);
    if (count === '0') {
        return Buffer.alloc(0);
    }
    const result = await git(cwd, [...QAAP_HANDOFF_GIT_MEMORY_BOUNDS, 'bundle', 'create', '-q', '-', ref, `^${exclude}`], { timeoutMs: 300_000, binaryStdout: true });
    const bundle = result.stdoutBuffer;
    if (result.status !== 0 || !bundle) {
        if (/maxBuffer/i.test(result.stderr)) {
            throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/largerThan', 'The changes to move are larger than {0} MB.',
                String(Math.floor(maxBytes / 1024 / 1024))));
        }
        throw new QaapHandoffError('snapshot_failed', nls.localize('theia/qaap/handoff/bundleFailed', 'Could not create the bundle: {0}', result.stderr.trim().slice(0, 300)));
    }
    if (bundle.length > maxBytes) {
        throw new QaapHandoffError('bundle_too_large', nls.localize('theia/qaap/handoff/overLimit', 'The changes to move are {0} MB; the limit is {1} MB.',
            String(Math.ceil(bundle.length / 1024 / 1024)), String(Math.floor(maxBytes / 1024 / 1024))));
    }
    return bundle;
}

export interface QaapParsedHandoffBundle {
    readonly prerequisites: readonly string[];
    readonly refs: ReadonlyArray<{ readonly sha: string; readonly name: string }>;
    /** Offset of the pack data. */
    readonly packOffset: number;
}

/** Parse a v2/v3 git bundle header (`# v2 git bundle`, `@capability` lines, `-<sha> comment`, `<sha> <ref>`, blank line). */
export function parseQaapHandoffBundle(bundle: Buffer): QaapParsedHandoffBundle {
    const headerEnd = bundle.indexOf('\n\n');
    if (headerEnd < 0 || headerEnd > 64 * 1024) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/notAGitBundle', 'Not a git bundle.'));
    }
    const lines = bundle.subarray(0, headerEnd).toString('utf8').split('\n');
    if (lines[0] !== '# v2 git bundle' && lines[0] !== '# v3 git bundle') {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/notAGitBundle', 'Not a git bundle.'));
    }
    const prerequisites: string[] = [];
    const refs: Array<{ sha: string; name: string }> = [];
    for (const line of lines.slice(1)) {
        if (line.startsWith('@')) {
            if (line !== '@object-format=sha1' && line !== '@object-format=sha256') {
                throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/unsupportedBundleCapability', 'Unsupported bundle capability.'));
            }
            continue;
        }
        const prerequisite = /^-([0-9a-f]{40}(?:[0-9a-f]{24})?)(?: .*)?$/.exec(line);
        if (prerequisite) {
            prerequisites.push(prerequisite[1]);
            continue;
        }
        const ref = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (refs\/\S+)$/.exec(line);
        if (!ref) {
            throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/malformedBundleHeader', 'Malformed bundle header.'));
        }
        refs.push({ sha: ref[1], name: ref[2] });
    }
    return { prerequisites, refs, packOffset: headerEnd + 2 };
}

/**
 * Check a bundle (exactly the expected ref at the expected commit, every prerequisite present) and import its pack with
 * `index-pack --stdin --fix-thin --strict` (objects checked like `transfer.fsckObjects`; nothing runs, no hooks), then
 * point `targetRef` at the snapshot. No file is written outside the object database, and only `targetRef` changes.
 */
export async function importQaapHandoffBundle(git: QaapHandoffGit, cwd: string, bundle: Buffer, sourceRef: string, targetRef: string,
    expectedSha: string): Promise<void> {
    if (!targetRef.startsWith('refs/qaap/handoff/')) {
        throw new QaapHandoffError('bad_request', nls.localize('theia/qaap/handoff/handoffBundlesOnlyWriteRefs', 'Handoff bundles only write refs/qaap/handoff/*.'));
    }
    if (bundle.length === 0) {
        // An empty bundle means the receiver already holds the snapshot (see writeQaapHandoffBundle).
        if (await gitTry(git, cwd, ['cat-file', '-e', `${expectedSha}^{commit}`]) === undefined) {
            throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theBundleIsEmptyBut', 'The bundle is empty but the snapshot is missing.'));
        }
        await gitOk(git, cwd, ['update-ref', targetRef, expectedSha]);
        return;
    }
    const parsed = parseQaapHandoffBundle(bundle);
    if (parsed.refs.length !== 1 || parsed.refs[0].name !== sourceRef || parsed.refs[0].sha !== expectedSha) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theBundleDoesNotCarry', 'The bundle does not carry the expected snapshot.'));
    }
    for (const prerequisite of parsed.prerequisites) {
        if (await gitTry(git, cwd, ['cat-file', '-e', `${prerequisite}^{commit}`]) === undefined) {
            throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theBundleNeedsACommit', 'The bundle needs a commit this repository does not have.'));
        }
    }
    const indexed = await git(cwd, [...QAAP_HANDOFF_GIT_MEMORY_BOUNDS, 'index-pack', '--stdin', '--fix-thin', '--strict', '--threads=1'], {
        input: bundle.subarray(parsed.packOffset), timeoutMs: 300_000,
    });
    if (indexed.status !== 0) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/importFailed', 'The bundle could not be imported: {0}', indexed.stderr.trim().slice(0, 300)));
    }
    if ((await git(cwd, ['rev-list', '--quiet', '--objects', expectedSha, ...parsed.prerequisites.map(sha => `^${sha}`)], { timeoutMs: 300_000 })).status !== 0) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theBundleIsIncomplete', 'The bundle is incomplete.'));
    }
    await gitOk(git, cwd, ['update-ref', targetRef, expectedSha]);
}

// ---------------------------------------------------------------------------------------------------------------
// Desktop → cloud
// ---------------------------------------------------------------------------------------------------------------

/** Repository-relative paths a client asked to leave out, validated (no absolute paths, no `..`, no NUL), deduped. */
export function normalizeQaapHandoffOmitPaths(paths: readonly unknown[] | undefined): string[] {
    const out = new Set<string>();
    for (const value of paths ?? []) {
        if (typeof value !== 'string') {
            continue;
        }
        const clean = value.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!clean || clean.length > 4096 || clean.startsWith('/') || /[\0\n]/.test(clean) || clean.split('/').some(part => part === '..' || part === '')) {
            continue;
        }
        out.add(clean);
        if (out.size >= 200) {
            break;
        }
    }
    return [...out];
}

/**
 * The upload of a move that leaves `omitPaths` out, built from derived objects only (the user's branch, history, index
 * and working tree are never touched): one commit `U` whose parent is the pushed base `P` and whose tree is the snapshot
 * S's tree with each omitted path put back to its version in `P` (or removed when `P` does not have it). The unpushed
 * commits do not travel as commits (they would still carry the omitted blobs, and rewriting them is not ours to do):
 * their changes arrive in the cloud as uncommitted changes on top of `P`, like the working-tree changes always do.
 * The manifest then names `P` as the head, so bringing the work back lands in a review worktree, never on the branch.
 */
async function deriveQaapHandoffUploadWithout(git: QaapHandoffGit, cwd: string, snapshotSha: string, baseSha: string,
    omitPaths: readonly string[], options: QaapHandoffSnapshotOptions): Promise<string> {
    const indexDir = await resolveTemporaryIndexDir(cwd, (dir, args) => git(dir, [...args]));
    if (!indexDir) {
        throw new QaapHandoffError('snapshot_failed', nls.localize('theia/qaap/handoff/notAGitRepository', 'Not a git repository.'));
    }
    const index = path.join(indexDir, `qaap-handoff-omit-${randomUUID()}.index`);
    const env = { GIT_INDEX_FILE: assertTemporaryIndexFile(index, cwd) };
    const remove = options.fileOps?.remove ?? (async (files: readonly string[]) => {
        await Promise.all(files.map(file => fs.promises.rm(file, { force: true }).catch(() => undefined)));
    });
    try {
        await gitOk(git, cwd, ['read-tree', `${snapshotSha}^{tree}`], { env });
        const baseEntries = await listOmittedBaseEntries(git, cwd, baseSha, omitPaths);
        const lines: string[] = [];
        for (const omitted of omitPaths) {
            const entry = baseEntries.get(omitted);
            lines.push(entry ? `${entry.mode} ${entry.sha}\t${omitted}\0` : `0 ${'0'.repeat(snapshotSha.length)}\t${omitted}\0`);
        }
        if (lines.length > 0) {
            await gitOk(git, cwd, ['update-index', '-z', '--index-info'], { env, input: lines.join('') });
        }
        const tree = (await gitOk(git, cwd, ['write-tree'], { env })).trim();
        const at = `${Math.floor((options.now?.() ?? Date.now()) / 1000)} +0000`;
        const upload = (await gitOk(git, cwd, ['-c', 'user.name=Qaap', '-c', 'user.email=qaap@localhost', '-c', 'commit.gpgsign=false',
            'commit-tree', tree, '-p', baseSha, '-m', 'qaap: handoff snapshot (unpushed commits as changes, large files left out)'], {
            env: { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
            input: EMPTY_TREE_INPUT,
        })).trim();
        return assertSha(upload, 'upload snapshot');
    } finally {
        await remove([index, `${index}.lock`]).catch(() => undefined);
    }
}

interface QaapHandoffBaseBlobEntry {
    readonly mode: string;
    readonly sha: string;
}

/**
 * Read the pushed-base version for each omit path. Ordinary pathspecs are grouped into bounded commands. Pathspec
 * syntax (magic, wildcards, escapes) stays one command per path so Git applies each pattern in its original context.
 */
async function listOmittedBaseEntries(git: QaapHandoffGit, cwd: string, baseSha: string,
    omitPaths: readonly string[]): Promise<Map<string, QaapHandoffBaseBlobEntry>> {
    const entries = new Map<string, QaapHandoffBaseBlobEntry>();
    let batch: string[] = [];
    let batchBytes = 0;
    const read = async (paths: readonly string[]): Promise<void> => {
        if (paths.length === 0) {
            return;
        }
        // `ls-tree -z P -- path...`: NUL-delimited entries preserve tabs, Unicode and arbitrary path bytes.
        const listed = await gitOk(git, cwd, ['ls-tree', '-z', baseSha, '--', ...paths]);
        for (const line of listed.split('\0')) {
            const separator = line.indexOf('\t');
            if (separator < 0) {
                continue;
            }
            const match = /^(\d+) blob ([0-9a-f]+)$/.exec(line.slice(0, separator));
            if (!match) {
                continue;
            }
            const file = line.slice(separator + 1);
            for (const omitted of paths) {
                if (file === omitted) {
                    entries.set(omitted, { mode: match[1], sha: match[2] });
                }
            }
        }
    };
    const flush = async (): Promise<void> => {
        await read(batch);
        batch = [];
        batchBytes = 0;
    };
    for (const omitted of omitPaths) {
        // Keep pathspecs whose Git syntax can alter another argument out of shared invocations.
        if (omitted.startsWith(':') || /[*?\\[]/.test(omitted)) {
            await flush();
            await read([omitted]);
            continue;
        }
        const bytes = Buffer.byteLength(omitted, 'utf8') + 1;
        if (batch.length > 0 && (batch.length >= OMIT_PATHSPEC_BATCH_COUNT || batchBytes + bytes > OMIT_PATHSPEC_BATCH_BYTES)) {
            await flush();
        }
        batch.push(omitted);
        batchBytes += bytes;
    }
    await flush();
    return entries;
}

/** What a move uploads: the snapshot as is, or (with omitted paths) the derived upload on the pushed base. */
interface QaapHandoffUploadPlan {
    readonly headSha: string;
    readonly snapshotSha: string;
    readonly skipped: readonly string[];
    readonly omitted: readonly string[];
}

async function planQaapHandoffUpload(git: QaapHandoffGit, repoRoot: string, snapshot: QaapHandoffSnapshotCommit, baseSha: string,
    options: QaapHandoffSnapshotOptions): Promise<QaapHandoffUploadPlan> {
    const omitted = normalizeQaapHandoffOmitPaths(options.omitPaths);
    if (omitted.length === 0) {
        return { headSha: snapshot.headSha, snapshotSha: snapshot.snapshotSha, skipped: snapshot.skipped, omitted };
    }
    const snapshotSha = await deriveQaapHandoffUploadWithout(git, repoRoot, snapshot.snapshotSha, baseSha, omitted, options);
    return { headSha: baseSha, snapshotSha, skipped: [...new Set([...snapshot.skipped, ...omitted])], omitted };
}

export interface QaapCreatedHandoffSnapshot {
    readonly manifest: QaapHandoffManifest;
    readonly bundle: Buffer;
}

/**
 * Snapshot `repoRoot` and write the bundle `S --not P` (P = {@link resolveQaapHandoffRemoteBase}). Keeps S alive under
 * `refs/qaap/handoff/<id>/out` (the return bundle is built against it).
 */
export async function createQaapHandoffSnapshot(git: QaapHandoffGit, repoRoot: string, conversationId: string,
    options: QaapHandoffSnapshotOptions & { readonly maxBundleBytes?: number } = {}): Promise<QaapCreatedHandoffSnapshot> {
    const outRef = qaapHandoffRef(conversationId, 'out');
    const base = await resolveQaapHandoffRemoteBase(git, repoRoot);
    const snapshot = await createQaapHandoffSnapshotCommit(git, repoRoot, options);
    // The snapshot commit is filtered, but the commits not pushed yet travel as they are: history cannot be filtered
    // without rewriting it, so a secret file in any of them refuses the move.
    const unpushed = await listQaapHandoffIntroducedBlobs(git, repoRoot, snapshot.headSha, base.baseSha);
    const secrets = [...new Set(unpushed.map(blob => blob.path).filter(isQaapHandoffDeniedPath))];
    if (secrets.length > 0) {
        throw new QaapHandoffError('secrets_in_unpushed_commits', nls.localize('theia/qaap/handoff/secretsInUnpushedCommits',
            'Commits that are not pushed yet contain secret files ({0}). Remove them from those commits before moving to the cloud.',
            secrets.slice(0, 10).join(', ')), { paths: secrets.slice(0, 50) });
    }
    const upload = await planQaapHandoffUpload(git, repoRoot, snapshot, base.baseSha, options);
    assertQaapHandoffBlobSizes(await listQaapHandoffIntroducedBlobs(git, repoRoot, upload.snapshotSha, base.baseSha),
        options.maxFileBytes ?? QAAP_HANDOFF_MAX_FILE_BYTES);
    await gitOk(git, repoRoot, ['update-ref', outRef, upload.snapshotSha]);
    const bundle = await writeQaapHandoffBundle(git, repoRoot, outRef, base.baseSha, options.maxBundleBytes);
    return {
        bundle,
        manifest: {
            repoIdentity: base.repoIdentity,
            ...(snapshot.branch ? { branch: snapshot.branch } : {}),
            headSha: upload.headSha,
            baseSha: base.baseSha,
            baseRef: base.baseRef,
            snapshotSha: upload.snapshotSha,
            excluded: snapshot.excluded,
            skipped: upload.skipped,
            changedFiles: upload.omitted.length > 0
                ? await countChangedPaths(git, repoRoot, base.baseSha, upload.snapshotSha)
                : snapshot.changedFiles,
            bytes: bundle.length,
        },
    };
}

/** What {@link previewQaapHandoffSnapshot} reports: the move's contents, without the bundle. */
export interface QaapHandoffSnapshotPreview {
    readonly repoIdentity: string;
    readonly branch?: string;
    readonly changedFiles: number;
    readonly unpushedCommits: number;
    /** Inflated size of the blobs the move would carry (unpushed commits and the changed files). */
    readonly bytes: number;
    readonly excluded: readonly string[];
    readonly skipped: readonly string[];
    /** Paths left out at the user's request ("Move without these files"). */
    readonly omitted?: readonly string[];
    /** With omitted paths: the unpushed commits arrive as uncommitted changes (their history stays here). */
    readonly commitsAsChanges?: boolean;
}

/**
 * Dry run of {@link createQaapHandoffSnapshot} for the confirmation dialog: the same remote-base, secret and size checks
 * (so it throws the same `no_remote_base`, `not_github_remote`, `secrets_in_unpushed_commits`, `bundle_too_large`), but
 * no ref is written and no bundle is built. The snapshot commit it creates is an unreferenced object (pruned by gc).
 */
export async function previewQaapHandoffSnapshot(git: QaapHandoffGit, repoRoot: string,
    options: QaapHandoffSnapshotOptions = {}): Promise<QaapHandoffSnapshotPreview> {
    const base = await resolveQaapHandoffRemoteBase(git, repoRoot);
    const snapshot = await createQaapHandoffSnapshotCommit(git, repoRoot, options);
    const unpushed = await listQaapHandoffIntroducedBlobs(git, repoRoot, snapshot.headSha, base.baseSha);
    const secrets = [...new Set(unpushed.map(blob => blob.path).filter(isQaapHandoffDeniedPath))];
    if (secrets.length > 0) {
        throw new QaapHandoffError('secrets_in_unpushed_commits', nls.localize('theia/qaap/handoff/secretsInUnpushedCommits',
            'Commits that are not pushed yet contain secret files ({0}). Remove them from those commits before moving to the cloud.',
            secrets.slice(0, 10).join(', ')), { paths: secrets.slice(0, 50) });
    }
    const upload = await planQaapHandoffUpload(git, repoRoot, snapshot, base.baseSha, options);
    const introduced = await listQaapHandoffIntroducedBlobs(git, repoRoot, upload.snapshotSha, base.baseSha);
    assertQaapHandoffBlobSizes(introduced, options.maxFileBytes ?? QAAP_HANDOFF_MAX_FILE_BYTES);
    const count = await gitTry(git, repoRoot, ['rev-list', '--count', snapshot.headSha, `^${base.baseSha}`]);
    const commitsAsChanges = upload.omitted.length > 0;
    return {
        repoIdentity: base.repoIdentity,
        ...(snapshot.branch ? { branch: snapshot.branch } : {}),
        changedFiles: commitsAsChanges ? await countChangedPaths(git, repoRoot, base.baseSha, upload.snapshotSha) : snapshot.changedFiles,
        unpushedCommits: count && /^\d+$/.test(count) ? Number(count) : 0,
        bytes: introduced.reduce((sum, blob) => sum + blob.size, 0),
        excluded: snapshot.excluded,
        skipped: upload.skipped.filter(item => !upload.omitted.includes(item)),
        ...(commitsAsChanges ? { omitted: upload.omitted, commitsAsChanges } : {}),
    };
}

async function countChangedPaths(git: QaapHandoffGit, cwd: string, from: string, to: string): Promise<number> {
    const out = await gitTry(git, cwd, ['diff-tree', '-r', '--no-renames', '-z', '--name-only', from, to]);
    return out ? out.split('\0').filter(Boolean).length : 0;
}

/** Validates a manifest received over the wire (shape and commit ids). */
export function parseQaapHandoffManifest(raw: unknown): QaapHandoffManifest {
    const value = (raw ?? {}) as Partial<QaapHandoffManifest>;
    const strings = (list: unknown): string[] => Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string').slice(0, 10_000) : [];
    if (typeof value.repoIdentity !== 'string' || !/^github:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.repoIdentity)
        // The same exclusion as `parseQaapGithubRepoIdentity`: an owner or repository of `.` or `..` is a path, not a name.
        || value.repoIdentity.slice('github:'.length).split('/').some(segment => segment === '.' || segment === '..')) {
        throw new QaapHandoffError('not_github_remote', nls.localize('theia/qaap/handoff/onlyRepositoriesWithAGithub', 'Only repositories with a GitHub remote can move to the cloud.'));
    }
    if (typeof value.baseRef !== 'string' || !/^[A-Za-z0-9._/-]{1,250}$/.test(value.baseRef) || value.baseRef.includes('..')) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/invalidBaseBranch', 'Invalid base branch.'));
    }
    return {
        repoIdentity: value.repoIdentity,
        ...(typeof value.branch === 'string' && value.branch.length <= 250 ? { branch: value.branch } : {}),
        headSha: assertSha(value.headSha, 'head commit'),
        baseSha: assertSha(value.baseSha, 'base commit'),
        baseRef: value.baseRef,
        snapshotSha: assertSha(value.snapshotSha, 'snapshot commit'),
        excluded: strings(value.excluded),
        skipped: strings(value.skipped),
        changedFiles: typeof value.changedFiles === 'number' && value.changedFiles >= 0 ? Math.floor(value.changedFiles) : 0,
        bytes: typeof value.bytes === 'number' && value.bytes >= 0 ? Math.floor(value.bytes) : 0,
    };
}

export interface QaapHandoffWorktreeFactory {
    /** A new task worktree of `repoRoot` checked out at `startSha` (detached or on its own branch). */
    (startSha: string): Promise<{ readonly worktreePath: string; readonly branch?: string }>;
}

export interface QaapApplyHandoffSnapshotInput {
    readonly git: QaapHandoffGit;
    readonly repoRoot: string;
    readonly bundle: Buffer;
    readonly manifest: QaapHandoffManifest;
    readonly conversationId: string;
    /** Fetch the manifest's base (`baseRef`) from the remote; called only when `baseSha` is missing locally. */
    readonly ensureBase: (manifest: QaapHandoffManifest) => Promise<void>;
    readonly createWorktree: QaapHandoffWorktreeFactory;
    /** Per-file cap of the introduced blobs (default {@link QAAP_HANDOFF_MAX_FILE_BYTES}). */
    readonly maxFileBytes?: number;
}

/**
 * Check a received snapshot and bring it into the repository's object database under `refs/qaap/handoff/<id>/<refName>`
 * (the base fetched when missing, the bundle imported strictly, the manifest relations and blob caps verified), without
 * touching any worktree. A mirror stops here; an import goes on with {@link applyQaapHandoffSnapshotIntoWorktree}.
 */
export async function importQaapHandoffSnapshotRefs(input: Omit<QaapApplyHandoffSnapshotInput, 'createWorktree'>, refName: 'in' | 'mirror' = 'in'): Promise<void> {
    const { git, repoRoot, manifest } = input;
    const targetRef = qaapHandoffRef(input.conversationId, refName);
    if (await gitTry(git, repoRoot, ['cat-file', '-e', `${manifest.baseSha}^{commit}`]) === undefined) {
        await input.ensureBase(manifest);
        if (await gitTry(git, repoRoot, ['cat-file', '-e', `${manifest.baseSha}^{commit}`]) === undefined) {
            throw new QaapHandoffError('no_remote_base', nls.localize('theia/qaap/handoff/theBaseCommitIsNot', 'The base commit is not on the GitHub remote; push the branch first.'));
        }
    }
    await importQaapHandoffBundle(git, repoRoot, input.bundle, qaapHandoffRef(input.conversationId, 'out'), targetRef, manifest.snapshotSha);
    if (await gitTry(git, repoRoot, ['rev-parse', '--verify', `${manifest.snapshotSha}^1`]) !== manifest.headSha) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theSnapshotIsNotA', 'The snapshot is not a child of the manifest head.'));
    }
    if ((await git(repoRoot, ['merge-base', '--is-ancestor', manifest.baseSha, manifest.headSha])).status !== 0) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theManifestBaseIsNot', 'The manifest base is not an ancestor of its head.'));
    }
    // What the pack brought, inflated, before anything is checked out (same caps as the sender).
    assertQaapHandoffBlobSizes(await listQaapHandoffIntroducedBlobs(git, repoRoot, manifest.snapshotSha, manifest.baseSha), input.maxFileBytes);
}

/** Bring a received snapshot into a new task worktree of `repoRoot`: HEAD at `headSha`, S's changes uncommitted. */
export async function applyQaapHandoffSnapshotIntoWorktree(input: QaapApplyHandoffSnapshotInput): Promise<{ readonly worktreePath: string; readonly branch?: string }> {
    await importQaapHandoffSnapshotRefs(input, 'in');
    const worktree = await input.createWorktree(input.manifest.headSha);
    await materializeQaapHandoffSnapshot(input.git, worktree.worktreePath, input.manifest.snapshotSha);
    return worktree;
}

/** Working tree = `snapshotSha`'s tree, index = HEAD: the snapshot's changes show as uncommitted. */
export async function materializeQaapHandoffSnapshot(git: QaapHandoffGit, worktreePath: string, snapshotSha: string): Promise<void> {
    await gitOk(git, worktreePath, ['read-tree', '-u', '--reset', `${snapshotSha}^{tree}`], { timeoutMs: 300_000 });
    await gitOk(git, worktreePath, ['reset', '-q'], { timeoutMs: 300_000 });
}

// ---------------------------------------------------------------------------------------------------------------
// Cloud → desktop
// ---------------------------------------------------------------------------------------------------------------

/** Snapshot C of the cloud worktree and bundle `C --not haveSha` (kept under `refs/qaap/handoff/<id>/return`). */
export async function createQaapReturnBundle(git: QaapHandoffGit, worktree: string, conversationId: string, haveSha: string,
    options: QaapHandoffSnapshotOptions & { readonly maxBundleBytes?: number; readonly maxInflatedBytes?: number } = {}
): Promise<{ readonly manifest: QaapHandoffReturnManifest; readonly bundle: Buffer }> {
    assertSha(haveSha, 'snapshot commit');
    if (await gitTry(git, worktree, ['cat-file', '-e', `${haveSha}^{commit}`]) === undefined) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theCloudDoesNotHave', 'The cloud does not have the snapshot the desktop holds.'));
    }
    const returnRef = qaapHandoffRef(conversationId, 'return');
    const snapshot = await createQaapHandoffSnapshotCommit(git, worktree, options);
    // The desktop runs the same checks on what this bundle brings and would refuse it after the lease was handed back:
    // refuse here instead, before the export commits the lease transition, so the work stays in the cloud to be fixed.
    const bundle = await asReturnTooLarge(async () => {
        assertQaapHandoffBlobSizes(await listQaapHandoffIntroducedBlobs(git, worktree, snapshot.snapshotSha, haveSha),
            options.maxFileBytes ?? QAAP_HANDOFF_MAX_FILE_BYTES, options.maxInflatedBytes ?? QAAP_HANDOFF_MAX_INFLATED_BYTES);
        await gitOk(git, worktree, ['update-ref', returnRef, snapshot.snapshotSha]);
        return writeQaapHandoffBundle(git, worktree, returnRef, haveSha, options.maxBundleBytes);
    });
    return {
        bundle,
        manifest: {
            haveSha,
            snapshotSha: snapshot.snapshotSha,
            headSha: snapshot.headSha,
            excluded: snapshot.excluded,
            skipped: snapshot.skipped,
            changedFiles: snapshot.changedFiles,
            bytes: bundle.length,
        },
    };
}

/**
 * Size refusals while building the return bundle become `return_too_large`: the cloud's own commits brought the
 * oversized files, so the user fixes them in the cloud (the lease stays there), not on the desktop.
 */
async function asReturnTooLarge<T>(job: () => Promise<T>): Promise<T> {
    try {
        return await job();
    } catch (error) {
        if (error instanceof QaapHandoffError && error.code === 'bundle_too_large') {
            throw new QaapHandoffError('return_too_large', nls.localize('theia/qaap/handoff/returnTooLarge',
                'The work in the cloud cannot come back to this computer ({0}). Remove those files from the cloud commits, then bring the conversation back.',
                error.message), error.details);
        }
        throw error;
    }
}

export function parseQaapHandoffReturnManifest(raw: unknown): QaapHandoffReturnManifest {
    const value = (raw ?? {}) as Partial<QaapHandoffReturnManifest>;
    const strings = (list: unknown): string[] => Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string').slice(0, 10_000) : [];
    return {
        haveSha: assertSha(value.haveSha, 'snapshot commit'),
        snapshotSha: assertSha(value.snapshotSha, 'return snapshot'),
        headSha: assertSha(value.headSha, 'cloud head'),
        excluded: strings(value.excluded),
        skipped: strings(value.skipped),
        changedFiles: typeof value.changedFiles === 'number' && value.changedFiles >= 0 ? Math.floor(value.changedFiles) : 0,
        bytes: typeof value.bytes === 'number' && value.bytes >= 0 ? Math.floor(value.bytes) : 0,
    };
}

export type QaapReturnApplyResult =
    /** The local tree was still S: it now holds C (and the branch moved to the cloud's commits). */
    | { readonly kind: 'fast-forward'; readonly replacedLocalEdits?: boolean }
    /** The local tree or HEAD changed meanwhile: C was put in a new task worktree; the local tree is untouched. */
    | { readonly kind: 'conflict'; readonly worktreePath: string; readonly branch?: string };

export interface QaapApplyReturnBundleInput {
    readonly git: QaapHandoffGit;
    readonly repoRoot: string;
    readonly conversationId: string;
    readonly bundle: Buffer;
    readonly returnManifest: QaapHandoffReturnManifest;
    /** HEAD of the repository when the conversation moved (S's parent). */
    readonly movedHeadSha: string;
    readonly createWorktree: QaapHandoffWorktreeFactory;
    readonly snapshotOptions?: QaapHandoffSnapshotOptions;
    /**
     * Automatic handoff: snapshot of the local tree taken when the computer went to sleep. When the tree (and HEAD) are
     * still exactly that snapshot, nobody touched anything since: the edits made after the last cloud sync are replaced by
     * the cloud result (the working tree goes back to `haveSha`, only the paths the snapshots cover) and the usual fast
     * path applies. The snapshot's own ref stays as the backup. Anything else keeps the conflict behaviour.
     */
    readonly replaceLocalEditsSince?: string;
}

/**
 * Apply the cloud's work locally. Fast path (HEAD unchanged since the move, the filtered working tree still equal to
 * S's tree, the cloud's HEAD a descendant of ours): switch the working tree from S to C, fast-forward the branch to the
 * cloud's commits and leave C's changes uncommitted. Otherwise the local tree is not touched and C is materialized in a
 * new task worktree, for the usual diff review / apply flow.
 */
export async function applyQaapReturnBundleLocally(input: QaapApplyReturnBundleInput): Promise<QaapReturnApplyResult> {
    const { git, repoRoot, returnManifest } = input;
    const haveSha = returnManifest.haveSha;
    const returnRef = qaapHandoffRef(input.conversationId, 'return');
    await importQaapHandoffBundle(git, repoRoot, input.bundle, returnRef, returnRef, returnManifest.snapshotSha);
    const cloudHead = returnManifest.headSha;
    if (await gitTry(git, repoRoot, ['rev-parse', '--verify', `${returnManifest.snapshotSha}^1`]) !== cloudHead) {
        throw new QaapHandoffError('bundle_invalid', nls.localize('theia/qaap/handoff/theReturnSnapshotIsNot', 'The return snapshot is not a child of the cloud head.'));
    }
    assertQaapHandoffBlobSizes(await listQaapHandoffIntroducedBlobs(git, repoRoot, returnManifest.snapshotSha, haveSha), input.snapshotOptions?.maxFileBytes);
    const descendant = cloudHead === input.movedHeadSha
        || (await git(repoRoot, ['merge-base', '--is-ancestor', input.movedHeadSha, cloudHead])).status === 0;
    const replacedLocalEdits = !!input.replaceLocalEditsSince && descendant
        && await resetUntouchedLocalTreeToSnapshot(git, repoRoot, input.replaceLocalEditsSince, haveSha, input.movedHeadSha, input.snapshotOptions);
    const localHead = await gitTry(git, repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    let fastPath = localHead === input.movedHeadSha && descendant;
    if (fastPath) {
        const local = await createQaapHandoffSnapshotCommit(git, repoRoot, input.snapshotOptions);
        const [localTree, haveTree] = await Promise.all([
            gitTry(git, repoRoot, ['rev-parse', `${local.snapshotSha}^{tree}`]),
            gitTry(git, repoRoot, ['rev-parse', `${haveSha}^{tree}`]),
        ]);
        fastPath = !!localTree && localTree === haveTree;
    }
    if (fastPath) {
        // Index = S (the working tree equals it), then a two-tree switch S → C: only paths that differ are touched, and
        // git refuses up front (changing nothing) if that would lose a local change.
        await gitOk(git, repoRoot, ['read-tree', `${haveSha}^{tree}`]);
        // Fill the fresh index's stat data so the switch below sees the (unchanged) files as up to date.
        await git(repoRoot, ['update-index', '-q', '--refresh'], { timeoutMs: 300_000 });
        const switched = await git(repoRoot, ['read-tree', '-m', '-u', `${haveSha}^{tree}`, `${returnManifest.snapshotSha}^{tree}`], { timeoutMs: 300_000 });
        if (switched.status === 0) {
            if (cloudHead !== localHead) {
                await gitOk(git, repoRoot, ['update-ref', '-m', 'qaap: bring back from cloud', 'HEAD', cloudHead, localHead!]);
            }
            await gitOk(git, repoRoot, ['reset', '-q'], { timeoutMs: 300_000 });
            return { kind: 'fast-forward', ...(replacedLocalEdits ? { replacedLocalEdits } : {}) };
        }
        // Put the index back (HEAD); the working tree was not changed.
        await gitOk(git, repoRoot, ['reset', '-q'], { timeoutMs: 300_000 });
    }
    const worktree = await input.createWorktree(cloudHead);
    await materializeQaapHandoffSnapshot(git, worktree.worktreePath, returnManifest.snapshotSha);
    return { kind: 'conflict', worktreePath: worktree.worktreePath, ...(worktree.branch ? { branch: worktree.branch } : {}) };
}

/**
 * The local tree is exactly the snapshot taken at suspend (HEAD unchanged, filtered working tree equal): put it back to
 * `haveSha`'s tree with a two-tree switch, so only paths the two snapshots differ on are touched (a file in neither, such as
 * an ignored file or a denied secret, is never read or removed), and git refuses without changing anything if a path is
 * not what the snapshot recorded. HEAD goes back to the mirror's head when the agent committed after the mirror (those
 * commits stay reachable from the suspend snapshot's ref). Returns false, with nothing changed, in every other case.
 */
async function resetUntouchedLocalTreeToSnapshot(git: QaapHandoffGit, repoRoot: string, suspendedSha: string, haveSha: string,
    movedHeadSha: string, snapshotOptions: QaapHandoffSnapshotOptions | undefined): Promise<boolean> {
    if (!SHA_PATTERN.test(suspendedSha) || !SHA_PATTERN.test(haveSha)) {
        return false;
    }
    const [suspendedTree, haveTree, localHead] = await Promise.all([
        gitTry(git, repoRoot, ['rev-parse', '--verify', `${suspendedSha}^{tree}`]),
        gitTry(git, repoRoot, ['rev-parse', '--verify', `${haveSha}^{tree}`]),
        gitTry(git, repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']),
    ]);
    if (!suspendedTree || !haveTree || !localHead || await gitTry(git, repoRoot, ['rev-parse', '--verify', `${suspendedSha}^1`]) !== localHead) {
        return false;
    }
    if (localHead !== movedHeadSha && (await git(repoRoot, ['merge-base', '--is-ancestor', movedHeadSha, localHead])).status !== 0) {
        return false;
    }
    const now = await createQaapHandoffSnapshotCommit(git, repoRoot, snapshotOptions);
    if (await gitTry(git, repoRoot, ['rev-parse', `${now.snapshotSha}^{tree}`]) !== suspendedTree) {
        return false;
    }
    await gitOk(git, repoRoot, ['read-tree', suspendedTree]);
    await git(repoRoot, ['update-index', '-q', '--refresh'], { timeoutMs: 300_000 });
    const switched = await git(repoRoot, ['read-tree', '-m', '-u', suspendedTree, haveTree], { timeoutMs: 300_000 });
    if (switched.status === 0 && localHead !== movedHeadSha) {
        await gitOk(git, repoRoot, ['update-ref', '-m', 'qaap: reset to the last cloud sync', 'HEAD', movedHeadSha, localHead]);
    }
    await gitOk(git, repoRoot, ['reset', '-q'], { timeoutMs: 300_000 });
    return switched.status === 0;
}
