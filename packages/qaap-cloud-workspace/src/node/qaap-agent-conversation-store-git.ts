// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Git utility helpers extracted from QaapAgentConversationStore.
// Pure functions that operate only on their parameters.

import { execFile, spawnSync, SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parseGitNumstat } from './qaap-agent-conversation-store-constants';
import { childProcessEnv, qaapGitReadEnv } from './qaap-child-process-env';
import type { QaapSandboxDirectStart } from './qaap-tenant-spawn-service';
import { collectQaapShortCommand, wasExecFileStopped } from './qaap-tenant-short-command';

const SAFE_GIT_CONFIG = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

/** Synchronous read-only Git seam; hosted callers provide the tenant-worker implementation. */
export type QaapGitReadSync = (cwd: string, args: readonly string[]) => SpawnSyncReturns<string>;

const localGitReadSync: QaapGitReadSync = (cwd, args) => spawnSync(
    'git',
    [...SAFE_GIT_CONFIG, ...args],
    { cwd, encoding: 'utf8', timeout: 4000, env: qaapGitReadEnv() },
);

/** Outcome of an async git child process; never rejects (spawn error, timeout or buffer overflow yield `status: null`). */
export interface QaapGitRunResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut?: boolean;
}

/** Async read-only Git seam (turn settle path); hosted callers provide the tenant-worker implementation. */
export type QaapGitRead = (cwd: string, args: readonly string[]) => Promise<QaapGitRunResult>;

export interface QaapRunGitAsyncOptions {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxBuffer?: number;
    /** Written to the process stdin, then closed (e.g. a patch for `git apply -`). A Buffer is written byte for byte. */
    readonly input?: string | Buffer;
    /** The same command, being started in the task sandbox without a local process; `file` and `args` only name it then. */
    readonly direct?: Promise<QaapSandboxDirectStart>;
}

/** Result of a git run whose stdout is kept as raw bytes, for patches that may hold non-UTF-8 text (see {@link runGitBufferAsync}). */
export interface QaapGitBufferRunResult {
    readonly status: number | null;
    readonly stdout: Buffer;
    readonly stderr: string;
    readonly timedOut?: boolean;
}

/** Default timeout for the turn-settle / checkpoint git commands. */
export const QAAP_GIT_DEFAULT_TIMEOUT_MS = 15_000;
/** `git add -A` hashes the whole worktree; large repos legitimately need longer. */
export const QAAP_GIT_ADD_ALL_TIMEOUT_MS = 60_000;

interface QaapGitProcessResult {
    readonly status: number | null;
    readonly stdout: string | Buffer;
    readonly stderr: string;
    readonly timedOut?: boolean;
}

/**
 * The shared core of {@link runGitAsync} and {@link runGitBufferAsync}: spawns git, decodes stdout with
 * `encoding` (or keeps it as a Buffer) and never rejects. Non-zero exit sets `status`; spawn failure,
 * timeout or buffer overflow yield `status: null`.
 */
function spawnGit(file: string, args: readonly string[], options: QaapRunGitAsyncOptions, encoding: 'utf8' | 'buffer'): Promise<QaapGitProcessResult> {
    if (options.direct) {
        return spawnGitDirectly(file, args, options, options.direct, encoding);
    }
    return new Promise<QaapGitProcessResult>(resolve => {
        try {
            const child = execFile(file, [...args], {
                cwd: options.cwd,
                // Never inherit the backend env by omission; an explicit env is stripped too.
                env: options.env ? childProcessEnv(options.env) : qaapGitReadEnv(),
                encoding,
                timeout: options.timeoutMs,
                killSignal: 'SIGKILL',
                maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
                windowsHide: true,
            }, (error, stdout, stderr) => {
                const out: string | Buffer = encoding === 'buffer'
                    ? (Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0))
                    : (typeof stdout === 'string' ? stdout : '');
                const err = typeof stderr === 'string' ? stderr : '';
                if (!error && wasExecFileStopped(child)) {
                    resolve({ status: null, stdout: out, stderr: err || `Command timed out: ${file}`, timedOut: true });
                    return;
                }
                if (!error) {
                    resolve({ status: 0, stdout: out, stderr: err });
                    return;
                }
                resolve(failedGit(error, out, err));
            });
            if (options.input !== undefined) {
                // A child that exits before reading its stdin raises EPIPE; the exit status already reports it.
                child.stdin?.on('error', () => undefined);
                child.stdin?.end(options.input);
            }
        } catch (error) {
            resolve({ status: null, stdout: encoding === 'buffer' ? Buffer.alloc(0) : '', stderr: error instanceof Error ? error.message : String(error) });
        }
    });
}

function failedGit(failure: Error & { code?: unknown; killed?: boolean; signal?: string | null }, stdout: string | Buffer, stderr: string): QaapGitProcessResult {
    const timedOut = failure.killed === true && failure.signal === 'SIGKILL';
    const status = typeof failure.code === 'number' && !timedOut ? failure.code : null;
    return { status, stdout, stderr: stderr || failure.message, timedOut: timedOut || undefined };
}

/** {@link spawnGit} for a command that the backend already started, or tried to, in the task sandbox. */
async function spawnGitDirectly(file: string, args: readonly string[], options: QaapRunGitAsyncOptions, direct: Promise<QaapSandboxDirectStart>,
    encoding: 'utf8' | 'buffer'): Promise<QaapGitProcessResult> {
    try {
        const { child, wrapped } = await direct;
        if (!child) {
            return await spawnGit(wrapped.file, wrapped.args, { ...options, direct: undefined }, encoding);
        }
        const { error, stdout, stderr } = await collectQaapShortCommand(child, [file, ...args].join(' '), {
            timeoutMs: options.timeoutMs, killSignal: 'SIGKILL', maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024, input: options.input,
        });
        const out = encoding === 'buffer' ? stdout : stdout.toString('utf8');
        const err = stderr.toString('utf8');
        return error ? failedGit(error, out, err) : { status: 0, stdout: out, stderr: err };
    } catch (error) {
        return { status: null, stdout: encoding === 'buffer' ? Buffer.alloc(0) : '', stderr: error instanceof Error ? error.message : String(error) };
    }
}

/**
 * Run a git (or tenant-wrapped git) process without blocking the event loop. Mirrors the
 * `spawnSync` result shape callers relied on: non-zero exit sets `status`; spawn failure,
 * timeout or buffer overflow yield `status: null`. Never rejects. stdout is decoded as UTF-8.
 */
export function runGitAsync(file: string, args: readonly string[], options: QaapRunGitAsyncOptions): Promise<QaapGitRunResult> {
    return spawnGit(file, args, options, 'utf8').then(result => ({
        status: result.status,
        stdout: typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8'),
        stderr: result.stderr,
        ...(result.timedOut ? { timedOut: true } : {}),
    }));
}

/**
 * Like {@link runGitAsync}, but stdout is returned as the exact bytes git wrote (no decoding). Use it for
 * `git diff --binary` output that is fed back to `git apply`, so non-UTF-8 text survives the round trip.
 */
export function runGitBufferAsync(file: string, args: readonly string[], options: QaapRunGitAsyncOptions): Promise<QaapGitBufferRunResult> {
    return spawnGit(file, args, options, 'buffer').then(result => ({
        status: result.status,
        stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
        stderr: result.stderr,
        ...(result.timedOut ? { timedOut: true } : {}),
    }));
}

export const localGitRead: QaapGitRead = (cwd, args) => runGitAsync('git', [...SAFE_GIT_CONFIG, ...args], { cwd, timeoutMs: 4000 });

/** True only when `cwd` itself is a git root/worktree — never walk to a parent repository. */
export function cwdIsGitRepository(cwd: string): boolean {
    try {
        return fs.existsSync(path.join(cwd, '.git'));
    } catch {
        return false;
    }
}

/**
 * Parse `owner/repo` from a GitHub remote URL. Uses `URL` for https remotes so a path like
 * `/juancristobalgd1/qaap.git` cannot match as owner=`juancristobalgd1`, name=`q` (the previous
 * unanchored `(.+?)(?:\.git)?` regex stopped at the first "git" substring).
 */
export function parseGithubRepoFromRemoteUrl(url: string): { owner: string; name: string } | undefined {
    const trimmed = url.trim();
    if (!trimmed) {
        return undefined;
    }
    const ssh = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(trimmed);
    if (ssh) {
        return { owner: ssh[1], name: ssh[2].replace(/\.git$/i, '') };
    }
    try {
        const withProtocol = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
            ? trimmed
            : `https://${trimmed}`;
        const parsed = new URL(withProtocol);
        if (!/(^|\.)github\.com$/i.test(parsed.hostname)) {
            return undefined;
        }
        const parts = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').split('/');
        if (parts.length >= 2 && parts[0] && parts[1]) {
            return { owner: parts[0], name: parts[1] };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

const GIT_ORIGIN_URL_ARGS: readonly string[] = ['remote', 'get-url', 'origin'];
const GIT_BRANCH_ARGS: readonly string[] = ['rev-parse', '--abbrev-ref', 'HEAD'];
const GIT_HEAD_ARGS: readonly string[] = ['rev-parse', 'HEAD'];

/** What a new turn records of its repository: the branch for the pull request link and the commit it starts from. */
export interface QaapTurnStartGit {
    readonly repo?: { owner: string; name: string };
    readonly branch?: string;
    readonly startSha?: string;
}

/** {@link parseGithubRepoFromCwd}, {@link readGitBranch} and {@link captureGitSha} from three parallel asynchronous reads. */
export async function readTurnStartGit(cwd: string, gitRead: QaapGitRead): Promise<QaapTurnStartGit> {
    const answers = new Map(await Promise.all([GIT_ORIGIN_URL_ARGS, GIT_BRANCH_ARGS, GIT_HEAD_ARGS].map(async args =>
        [args, await gitRead(cwd, args)] as const)));
    const answered: QaapGitReadSync = (_cwd, args) => ({ ...answers.get(args)!, pid: 0, output: [], signal: null }); // eslint-disable-line no-null/no-null
    return { repo: parseGithubRepoFromCwd(cwd, answered), branch: readGitBranch(cwd, answered), startSha: captureGitSha(cwd, answered) };
}

export function parseGithubRepoFromCwd(cwd: string, gitRead: QaapGitReadSync = localGitReadSync): { owner: string; name: string } | undefined {
    if (!cwdIsGitRepository(cwd)) {
        return undefined;
    }
    try {
        const result = gitRead(cwd, GIT_ORIGIN_URL_ARGS);
        if (result.status !== 0) {
            return undefined;
        }
        return parseGithubRepoFromRemoteUrl(result.stdout);
    } catch { /* not a git repo */ }
    return undefined;
}

export function readGitBranch(cwd: string, gitRead: QaapGitReadSync = localGitReadSync): string | undefined {
    try {
        const result = gitRead(cwd, GIT_BRANCH_ARGS);
        if (result.status === 0) {
            const branch = result.stdout.trim();
            return branch && branch !== 'HEAD' ? branch : undefined;
        }
    } catch { /* not a git repo */ }
    return undefined;
}

export function captureGitSha(cwd: string, gitRead: QaapGitReadSync = localGitReadSync): string | undefined {
    try {
        const result = gitRead(cwd, GIT_HEAD_ARGS);
        if (result.status === 0) {
            return result.stdout.trim();
        }
    } catch { /* not a git repo */ }
    return undefined;
}

/**
 * Serializes async git jobs per repository (normalized cwd). Two turns settling on the same
 * checkout (peer runs, rewind during settle) must not interleave their `read-tree`/`add -A`/
 * `update-ref` sequences or race on `.git/index.lock`. Jobs on different repositories run in
 * parallel. A job failure never poisons the chain for later jobs.
 */
export class QaapGitCwdSerializer {
    protected readonly tails = new Map<string, Promise<unknown>>();

    run<T>(cwd: string, job: () => Promise<T>): Promise<T> {
        const key = this.keyFor(cwd);
        const previous = this.tails.get(key) ?? Promise.resolve();
        const result = previous.then(job, job);
        const tail = result.then(() => undefined, () => undefined);
        this.tails.set(key, tail);
        void tail.then(() => {
            if (this.tails.get(key) === tail) {
                this.tails.delete(key);
            }
        });
        return result;
    }

    /** Number of repositories with queued/running jobs (test/diagnostic seam). */
    get pendingKeys(): number {
        return this.tails.size;
    }

    protected keyFor(cwd: string): string {
        const resolved = path.resolve(cwd);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
}

/**
 * Line counts changed since `startSha` (committed) plus the uncommitted worktree, and the number of
 * distinct tracked paths behind them; async so settling never blocks the backend.
 */
export async function computeGitDiffStats(cwd: string, startSha?: string, gitRead: QaapGitRead = localGitRead): Promise<QaapGitDiffStats | undefined> {
    try {
        let added = 0;
        let removed = 0;
        const paths = new Set<string>();
        if (startSha) {
            const committed = await gitRead(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', `${startSha}..HEAD`]);
            if (committed.status === 0 && committed.stdout) {
                const stats = parseGitNumstat(committed.stdout);
                added += stats.added;
                removed += stats.removed;
                stats.paths.forEach(p => paths.add(p));
            }
        }
        const uncommitted = await gitRead(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', 'HEAD']);
        if (uncommitted.status === 0 && uncommitted.stdout) {
            const stats = parseGitNumstat(uncommitted.stdout);
            added += stats.added;
            removed += stats.removed;
            stats.paths.forEach(p => paths.add(p));
        }
        if (added === 0 && removed === 0) {
            return undefined;
        }
        return { added, removed, files: paths.size };
    } catch {
        return undefined;
    }
}

/** Result of {@link computeGitDiffStats}. */
export interface QaapGitDiffStats {
    readonly added: number;
    readonly removed: number;
    /** Distinct tracked paths in the numstat output (untracked files are not counted). */
    readonly files?: number;
}

export function checkpointLabel(content: string): string {
    const clean = content.replace(/\s+/g, ' ').trim();
    return clean.length > 60 ? `${clean.slice(0, 57)}…` : (clean || 'Turn');
}

export function isDirectory(target: string): boolean {
    try {
        return fs.statSync(target).isDirectory();
    } catch {
        return false;
    }
}
