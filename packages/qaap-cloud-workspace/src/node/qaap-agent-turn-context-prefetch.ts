// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import type { SpawnSyncReturns } from 'child_process';

/**
 * Turn-context prefetch. Before an agent spawns, the git and search reads that the turn's
 * synchronous readers will make are started in parallel with async `execFile`. The synchronous
 * readers then take the finished result from this cache (single use) instead of running
 * `spawnSync` one after another on the event loop. Whatever is not in the cache is read
 * synchronously exactly as before, so the prompt text and baseline values do not change.
 */

/** Same ceiling the synchronous git readers use (`readGitSync` default). */
export const TURN_PREFETCH_GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** Same ceiling `readRelevantFiles` uses for its `rg` run. */
export const TURN_PREFETCH_RG_MAX_BUFFER = 4 * 1024 * 1024;
/** Same per-process budget the synchronous readers use. */
export const TURN_PREFETCH_EXEC_TIMEOUT_MS = 4000;
/** Upper bound the spawn path waits for the prefetch before falling back to synchronous reads. */
export const TURN_PREFETCH_WAIT_MS = 5000;
export const TURN_PREFETCH_CACHE_MAX_ENTRIES = 64;
export const TURN_PREFETCH_CACHE_TTL_MS = 30_000;

// ─── Shared argument lists (the synchronous readers and the prefetch both read these) ───

/** `readGitStatusSnapshot`: branch, working tree and recent commits. */
export const TURN_GIT_BRANCH_ARGS: readonly string[] = ['rev-parse', '--abbrev-ref', 'HEAD'];
export const TURN_GIT_STATUS_ARGS: readonly string[] = ['status', '--porcelain'];
export const TURN_GIT_LOG_ARGS: readonly string[] = ['log', '--oneline', '-5'];
/** `captureWorktreeStatus`: baseline porcelain listing with untracked files expanded. */
export const TURN_GIT_WORKTREE_STATUS_ARGS: readonly string[] = ['status', '--porcelain', '--untracked-files=all'];
/** `captureWorktreeFingerprint`: the three calls it always makes. What it hashes afterwards depends on their output. */
export const TURN_GIT_FINGERPRINT_HEAD_ARGS: readonly string[] = ['rev-parse', '--verify', 'HEAD'];
export const TURN_GIT_FINGERPRINT_DIFF_ARGS: readonly string[] =
    ['diff', '--no-ext-diff', '--no-textconv', '--raw', '-z', '--no-renames', '--no-abbrev', 'HEAD', '--'];
/** Patch of the paths whose raw bytes do not say what git would compare; not prefetched. */
export const TURN_GIT_FINGERPRINT_PATCH_ARGS: readonly string[] = ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'];
export const TURN_GIT_FINGERPRINT_UNTRACKED_ARGS: readonly string[] = ['ls-files', '--others', '--exclude-standard', '-z'];

/** `captureWorktreeBaseline`: the changed paths and the commit the turn starts from. */
export const TURN_GIT_BASELINE_CHANGES_ARGS: readonly string[] = ['status', '--porcelain', '-z', '--untracked-files=all'];
export const TURN_GIT_BASELINE_HEAD_ARGS: readonly string[] = ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'];

// ─── Calls, keys and results ─────────────────────────────────────────────────

/** One process the synchronous readers would run. `kind` says how it is wrapped for the tenant. */
export interface TurnPrefetchCall {
    readonly kind: 'git' | 'process';
    readonly cwd: string;
    /** `git` for git calls; the program name for `process` calls. */
    readonly file: string;
    readonly args: readonly string[];
    readonly maxBuffer: number;
}

/** The value a synchronous reader would have received from `spawnSync`, detached from the child process. */
export interface TurnPrefetchResult {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly error?: Error;
}

/**
 * Cache key. The directory is resolved so a trailing slash or a relative spelling of the same cwd
 * still matches; the arguments and buffer limit are exact, so a key only matches the same process.
 */
export function turnPrefetchKey(call: TurnPrefetchCall): string {
    return JSON.stringify([call.kind, path.resolve(call.cwd), call.file, [...call.args], call.maxBuffer]);
}

/** Git calls the turn's status snapshot and worktree baseline make for `cwd`. */
export function buildTurnGitPrefetchCalls(
    cwd: string,
    options?: { readonly includeStatus?: boolean },
): TurnPrefetchCall[] {
    const git = (args: readonly string[], maxBuffer: number): TurnPrefetchCall => ({ kind: 'git', cwd, file: 'git', args, maxBuffer });
    const calls: TurnPrefetchCall[] = [
        git(TURN_GIT_BRANCH_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
    ];
    if (options?.includeStatus !== false) {
        calls.push(git(TURN_GIT_STATUS_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER));
    }
    calls.push(
        git(TURN_GIT_LOG_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_WORKTREE_STATUS_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_FINGERPRINT_HEAD_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_FINGERPRINT_DIFF_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_FINGERPRINT_UNTRACKED_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_BASELINE_CHANGES_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
        git(TURN_GIT_BASELINE_HEAD_ARGS, TURN_PREFETCH_GIT_MAX_BUFFER),
    );
    return calls;
}

// ─── Single-use, bounded, time-limited cache ─────────────────────────────────

interface TurnPrefetchEntry {
    readonly value: TurnPrefetchResult;
    readonly expiresAt: number;
}

export class TurnContextPrefetchCache {

    protected readonly entries = new Map<string, TurnPrefetchEntry>();

    constructor(
        protected readonly now: () => number = () => Date.now(),
        protected readonly maxEntries: number = TURN_PREFETCH_CACHE_MAX_ENTRIES,
        protected readonly ttlMs: number = TURN_PREFETCH_CACHE_TTL_MS,
    ) { }

    get size(): number {
        return this.entries.size;
    }

    put(key: string, value: TurnPrefetchResult): void {
        this.entries.delete(key);
        this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
        this.evict();
    }

    /** Returns the stored value and removes it: a prefetched result is used once. Expired entries are never returned. */
    take(key: string): TurnPrefetchResult | undefined {
        const entry = this.entries.get(key);
        this.entries.delete(key);
        if (!entry || entry.expiresAt <= this.now()) {
            return undefined;
        }
        return entry.value;
    }

    delete(key: string): void {
        this.entries.delete(key);
    }

    protected evict(): void {
        const now = this.now();
        for (const [key, entry] of this.entries) {
            if (entry.expiresAt <= now) {
                this.entries.delete(key);
            }
        }
        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next();
            if (oldest.done) {
                break;
            }
            this.entries.delete(oldest.value);
        }
    }
}

/** Process-wide cache used by the turn path. Keys include the cwd, so one turn never reads another's result. */
export const turnContextPrefetchCache = new TurnContextPrefetchCache();

function toSpawnSyncReturns(result: TurnPrefetchResult): SpawnSyncReturns<string> {
    return {
        pid: 0,
        output: [null, result.stdout, result.stderr],
        stdout: result.stdout,
        stderr: result.stderr,
        status: result.status,
        signal: null,
        ...(result.error ? { error: result.error } : {}),
    } as unknown as SpawnSyncReturns<string>;
}

/**
 * Synchronous read seam. If the prefetch stored a result for this exact call, return it (and drop
 * it from the cache). Otherwise run `fallback`, which is the synchronous read used before.
 */
export function takePrefetchedOr(
    call: TurnPrefetchCall,
    fallback: () => SpawnSyncReturns<string>,
    cache: TurnContextPrefetchCache = turnContextPrefetchCache,
): SpawnSyncReturns<string> {
    const hit = cache.take(turnPrefetchKey(call));
    return hit ? toSpawnSyncReturns(hit) : fallback();
}

/** Reads that only add hints to the prompt: a failed one is not worth a second, synchronous run. */
const TURN_HINT_ARGS: readonly (readonly string[])[] = [TURN_GIT_BRANCH_ARGS, TURN_GIT_LOG_ARGS];
/** Without these, files the user changed before the turn would count as the agent's. */
const TURN_BASELINE_ARGS: readonly (readonly string[])[] = [TURN_GIT_BASELINE_CHANGES_ARGS, TURN_GIT_BASELINE_HEAD_ARGS];

/**
 * Whether the reader may take `result` instead of reading by itself. An answer of the program always, whatever its exit
 * code. A call without one (timeout, or 126, 127 and 255: the sandbox could not be reached or the connection broke) is read
 * again, except for searches and hints, and except for a timeout outside the baseline: the synchronous reader would likely
 * block the backend until the same timeout.
 */
function isUsableResult(call: TurnPrefetchCall, result: TurnPrefetchResult): boolean {
    if (result.status !== null && result.status < 126 || result.status === 128 || call.kind === 'process' || TURN_HINT_ARGS.includes(call.args)) { // eslint-disable-line no-null/no-null
        return true;
    }
    return (result.error as { killed?: boolean } | undefined)?.killed === true && !TURN_BASELINE_ARGS.includes(call.args);
}

// ─── Parallel prefetch ───────────────────────────────────────────────────────

export interface TurnContextPrefetchInput {
    readonly calls: readonly TurnPrefetchCall[];
    /** Runs one call asynchronously with the same tenant wrapping and limits as its synchronous twin. */
    readonly run: (call: TurnPrefetchCall) => Promise<TurnPrefetchResult>;
    readonly cache?: TurnContextPrefetchCache;
    readonly timeoutMs?: number;
}

/**
 * Starts every call at once and resolves when they have all settled or when `timeoutMs` elapses,
 * whichever comes first. On timeout the batch is discarded: late results are not stored and any
 * already stored for this batch are removed, so a turn never reads a value from a stale read. The
 * promise never rejects. A failed call is stored as a failed result, which the synchronous reader turns into the
 * same fallback it would have produced itself, or left out so that the reader tries again (see `isUsableResult`).
 */
export async function prefetchTurnContext(input: TurnContextPrefetchInput): Promise<void> {
    const cache = input.cache ?? turnContextPrefetchCache;
    const timeoutMs = input.timeoutMs ?? TURN_PREFETCH_WAIT_MS;
    let discarded = false;
    const settled = Promise.all(input.calls.map(async call => {
        let result: TurnPrefetchResult;
        try {
            result = await input.run(call);
        } catch (error) {
            result = { status: null, stdout: '', stderr: '', error: error instanceof Error ? error : new Error(String(error)) };
        }
        if (!discarded && isUsableResult(call, result)) {
            cache.put(turnPrefetchKey(call), result);
        }
    })).then(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
        timer = setTimeout(() => {
            discarded = true;
            for (const call of input.calls) {
                cache.delete(turnPrefetchKey(call));
            }
            resolve();
        }, timeoutMs);
    });
    try {
        await Promise.race([settled, deadline]);
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
}
