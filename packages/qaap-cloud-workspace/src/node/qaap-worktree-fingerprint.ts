// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Fingerprint of a working tree, used to answer "did anything change since the baseline?".
 *
 * A fingerprint is only ever compared with another one, so it does not need the patch text: for each tracked
 * path that differs from HEAD, its mode and the blob id of its bytes say the same thing. Building the binary
 * patch of a large or binary change costs seconds and can exceed the output buffer; hashing is cached per file.
 *
 * Where git may not compare the bytes on disk (clean filters, `ident`, encodings, line ending conversion), and
 * for symlinks, submodules and anything unusual, the patch of exactly those paths is hashed, as before. Which
 * of the two a file gets depends on attributes and configuration only, never on its current bytes: otherwise two
 * states git calls identical (CRLF and LF) would differ. Staged and unstaged edits of the same content give the
 * same fingerprint.
 *
 * The algorithm is written once as a generator of git calls, driven synchronously or asynchronously.
 */

import { createHash } from 'crypto';
import type { SpawnSyncReturns } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    TURN_GIT_FINGERPRINT_DIFF_ARGS,
    TURN_GIT_FINGERPRINT_HEAD_ARGS,
    TURN_GIT_FINGERPRINT_PATCH_ARGS,
    TURN_GIT_FINGERPRINT_UNTRACKED_ARGS,
} from './qaap-agent-turn-context-prefetch';
import { QaapUntrackedHashCache, untrackedStatSignature, type QaapUntrackedHashEntry } from './qaap-untracked-hash-cache';

export const WORKTREE_FINGERPRINT_MAX_BUFFER = 64 * 1024 * 1024;
/** Byte budget of the files hashed per call, applied to untracked files and to changed tracked files separately. */
export const WORKTREE_FINGERPRINT_MAX_UNTRACKED_BYTES = 512 * 1024 * 1024;
export const WORKTREE_FINGERPRINT_HASH_BATCH_SIZE = 128;
/** Marks the current format. Stored fingerprints without it were hashed from the full patch. */
export const WORKTREE_FINGERPRINT_PREFIX = 'v2:';
/** Git processes the asynchronous driver runs at once. */
const ASYNC_GIT_CONCURRENCY = 4;
/** Upper bound of path bytes in one command line; Windows allows 32767 characters in all. */
const PATH_ARGS_MAX_BYTES = 24 * 1024;

/** Values of `core.autocrlf` that switch it off; anything else may convert. */
const GIT_FALSE = ['', 'false', 'no', 'off', '0'];

const ATTRIBUTE_NAMES = ['filter', 'ident', 'working-tree-encoding', 'text', 'eol', 'crlf'];

export type QaapGitReadResult = Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'error'>;

/** A batch of independent git calls; the driver answers with one result per call, in order. */
type GitSteps<T> = Generator<readonly (readonly string[])[], T, readonly QaapGitReadResult[]>;

/** `hash-object --no-filters` results, shared by every caller of this backend. */
export const worktreeFingerprintCache = new QaapUntrackedHashCache();

export function runWorktreeFingerprintSync(
    cwd: string,
    gitRead: (args: readonly string[]) => QaapGitReadResult,
    cache: QaapUntrackedHashCache,
    baseline?: string,
): string | undefined {
    const steps = fingerprintSteps(cwd, cache, baseline);
    let step = steps.next();
    while (!step.done) {
        step = steps.next(step.value.map(gitRead));
    }
    return step.value;
}

export async function runWorktreeFingerprintAsync(
    cwd: string,
    gitRead: (args: readonly string[]) => Promise<QaapGitReadResult>,
    cache: QaapUntrackedHashCache,
    baseline?: string,
): Promise<string | undefined> {
    const steps = fingerprintSteps(cwd, cache, baseline);
    let step = steps.next();
    while (!step.done) {
        const calls = step.value;
        const results: QaapGitReadResult[] = [];
        for (let offset = 0; offset < calls.length; offset += ASYNC_GIT_CONCURRENCY) {
            results.push(...await Promise.all(calls.slice(offset, offset + ASYNC_GIT_CONCURRENCY).map(gitRead)));
        }
        step = steps.next(results);
    }
    return step.value;
}

function output(result: QaapGitReadResult): string | undefined {
    return result.status === 0 && !result.error && typeof result.stdout === 'string' ? result.stdout : undefined;
}

/** `undefined` when the path escapes the worktree. */
function resolveInside(root: string, relativePath: string): string | undefined {
    const absolutePath = path.resolve(root, relativePath);
    const relative = path.relative(root, absolutePath);
    return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : absolutePath;
}

function chunkPaths(paths: readonly string[], maxCount: number): string[][] {
    const chunks: string[][] = [];
    let chunk: string[] = [];
    let bytes = 0;
    for (const item of paths) {
        const size = Buffer.byteLength(item) + 1;
        if (chunk.length > 0 && (chunk.length >= maxCount || bytes + size > PATH_ARGS_MAX_BYTES)) {
            chunks.push(chunk);
            chunk = [];
            bytes = 0;
        }
        chunk.push(item);
        bytes += size;
    }
    if (chunk.length > 0) {
        chunks.push(chunk);
    }
    return chunks;
}

interface HashedFile {
    readonly relativePath: string;
    readonly signature: string;
    readonly settled: boolean;
}

/** Blob ids of `files`, reading only those whose identity changed since the last scan of this directory. */
function* blobIds(
    root: string, files: readonly HashedFile[], oidLength: number, cache: QaapUntrackedHashCache,
): GitSteps<string[] | undefined> {
    const cached = cache.entries(root);
    const nextCached = new Map<string, QaapUntrackedHashEntry>();
    const oids = new Array<string>(files.length);
    const misses: number[] = [];
    files.forEach(({ relativePath, signature }, index) => {
        const entry = cached?.get(relativePath);
        if (entry?.signature === signature && entry.oid.length === oidLength) {
            oids[index] = entry.oid;
            nextCached.set(relativePath, entry);
        } else {
            misses.push(index);
        }
    });
    const paths = chunkPaths(misses.map(index => files[index].relativePath), WORKTREE_FINGERPRINT_HASH_BATCH_SIZE);
    let next = 0;
    const batches = paths.map(batch => {
        const start = next;
        next += batch.length;
        return misses.slice(start, next);
    });
    if (batches.length > 0) {
        const results = yield paths.map(batch => ['hash-object', '--no-filters', '--', ...batch]);
        for (let position = 0; position < batches.length; position++) {
            const batch = batches[position];
            const lines = output(results[position])?.split('\n').filter(Boolean);
            if (lines?.length !== batch.length) {
                return undefined;
            }
            batch.forEach((index, line) => {
                const { relativePath, signature, settled } = files[index];
                oids[index] = lines[line];
                if (settled) {
                    nextCached.set(relativePath, { signature, oid: lines[line] });
                }
            });
        }
    }
    cache.replace(root, nextCached);
    return oids;
}

interface UntrackedScan {
    /** Feeds the untracked section once the contents have been hashed. */
    readonly header: (string | Buffer)[];
    readonly files: HashedFile[];
}

function scanUntracked(root: string, listing: string, cache: QaapUntrackedHashCache, scanStartedAt: number): UntrackedScan | undefined {
    const header: (string | Buffer)[] = [];
    const files: HashedFile[] = [];
    let bytes = 0n;
    try {
        for (const relativePath of listing.split('\0')) {
            if (!relativePath) {
                continue;
            }
            const absolutePath = resolveInside(root, relativePath);
            if (absolutePath === undefined) {
                return undefined;
            }
            const stat = fs.lstatSync(absolutePath, { bigint: true });
            header.push(relativePath, '\0', `${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, '\0');
            if (stat.isFile()) {
                bytes += stat.size;
                if (bytes > BigInt(WORKTREE_FINGERPRINT_MAX_UNTRACKED_BYTES)) {
                    return undefined;
                }
                files.push({ relativePath, signature: untrackedStatSignature(stat), settled: cache.isSettled(stat, scanStartedAt) });
            } else if (stat.isSymbolicLink()) {
                header.push(fs.readlinkSync(absolutePath), '\0');
            }
        }
    } catch {
        return undefined;
    }
    return { header, files };
}

interface TrackedChange {
    readonly relativePath: string;
    readonly oldMode: string;
    readonly newMode: string;
    readonly oldOid: string;
    /** All zeros when git has not computed it: the content is only in the working tree. */
    readonly newOid: string;
    readonly status: string;
}

function parseRawDiff(raw: string): TrackedChange[] | undefined {
    const tokens = raw.split('\0');
    const changes: TrackedChange[] = [];
    for (let index = 0; index + 1 < tokens.length; index += 2) {
        const [oldMode, newMode, oldOid, newOid, status] = tokens[index].slice(1).split(' ');
        const relativePath = tokens[index + 1];
        // A path that is not valid UTF-8 cannot be read back from here, so no verdict is better than a partial one.
        if (!tokens[index].startsWith(':') || !status || !relativePath || relativePath.includes('\uFFFD')) {
            return undefined;
        }
        changes.push({ relativePath, oldMode, newMode, oldOid, newOid, status });
    }
    return changes.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
}

interface Attributes {
    readonly [name: string]: string | undefined;
}

/**
 * Whether git may store something other than the bytes on disk for a file with these attributes, for any
 * content the file could have.
 */
function mayConvert(attributes: Attributes, autocrlf: string): boolean {
    const set = (name: string) => {
        const value = attributes[name];
        return value !== undefined && value !== 'unspecified' && value !== 'unset';
    };
    if (set('filter') || set('ident') || set('working-tree-encoding')) {
        return true;
    }
    if (attributes.text === 'unset' || attributes.crlf === 'unset') {
        return false;
    }
    return set('text') || set('eol') || set('crlf') || !GIT_FALSE.includes(autocrlf);
}

interface TrackedDigest {
    /** One `mode oid path` record per changed path that needs no patch. */
    readonly records: string[];
    readonly patch: string;
    readonly untrackedOids: readonly string[];
}

function* trackedDigest(
    root: string, changes: readonly TrackedChange[], untracked: readonly HashedFile[], oidLength: number,
    cache: QaapUntrackedHashCache, scanStartedAt: number,
): GitSteps<TrackedDigest | undefined> {
    const records: string[] = [];
    const patchPaths = new Set<string>();
    const candidates: (HashedFile & { readonly change: TrackedChange })[] = [];
    let bytes = 0n;
    for (const change of changes) {
        const { relativePath, newMode, status } = change;
        if (status === 'D') {
            records.push(`deleted ${relativePath}`);
            continue;
        }
        if (newMode !== '100644' && newMode !== '100755') {
            patchPaths.add(relativePath);
            continue;
        }
        const absolutePath = resolveInside(root, relativePath);
        if (absolutePath === undefined) {
            return undefined;
        }
        let stat: fs.BigIntStats;
        try {
            stat = fs.lstatSync(absolutePath, { bigint: true });
        } catch {
            // Sparse or assume-unchanged entries: git answers from the index.
            patchPaths.add(relativePath);
            continue;
        }
        if (!stat.isFile()) {
            patchPaths.add(relativePath);
            continue;
        }
        bytes += stat.size;
        if (bytes > BigInt(WORKTREE_FINGERPRINT_MAX_UNTRACKED_BYTES)) {
            return undefined;
        }
        candidates.push({
            change, relativePath, signature: untrackedStatSignature(stat), settled: cache.isSettled(stat, scanStartedAt),
        });
    }

    const hashable: typeof candidates = [];
    if (candidates.length > 0) {
        const batches = chunkPaths(candidates.map(candidate => candidate.relativePath), WORKTREE_FINGERPRINT_HASH_BATCH_SIZE * 4);
        const [autocrlfResult, ...attributeResults] = yield [
            ['config', '--get', 'core.autocrlf'],
            ...batches.map(batch => ['check-attr', '-z', ...ATTRIBUTE_NAMES, '--', ...batch]),
        ];
        // `git config --get` exits 1 for an unset key, which `execFile` also reports as an error. A process
        // that could not run or timed out has no status.
        if (autocrlfResult.status !== 0 && autocrlfResult.status !== 1) {
            return undefined;
        }
        const autocrlf = autocrlfResult.stdout.trim().toLowerCase();
        const attributes = new Map<string, Record<string, string>>();
        for (const result of attributeResults) {
            const fields = output(result)?.split('\0');
            if (fields === undefined) {
                return undefined;
            }
            for (let index = 0; index + 2 < fields.length; index += 3) {
                const entry = attributes.get(fields[index]) ?? {};
                entry[fields[index + 1]] = fields[index + 2];
                attributes.set(fields[index], entry);
            }
        }
        for (const candidate of candidates) {
            const entry = attributes.get(candidate.relativePath);
            if (entry === undefined) {
                return undefined;
            }
            if (mayConvert(entry, autocrlf)) {
                patchPaths.add(candidate.relativePath);
            } else {
                hashable.push(candidate);
            }
        }
    }

    // git has already named the content of a staged entry, so those files are not read.
    const zero = '0'.repeat(oidLength);
    const unread = hashable.filter(file => file.change.newOid === zero);
    // One scan for tracked and untracked files: the cache replaces a directory's entries as a whole.
    const contentOids = yield* blobIds(root, [...unread, ...untracked], oidLength, cache);
    if (contentOids === undefined) {
        return undefined;
    }
    const contentByPath = new Map(unread.map((file, index) => [file.relativePath, contentOids[index]]));
    for (const { relativePath, change } of hashable) {
        const oid = change.newOid === zero ? contentByPath.get(relativePath)! : change.newOid;
        // An entry identical to HEAD (unmerged, or staged and then put back) is not a change.
        if (change.status === 'A' || change.newMode !== change.oldMode || oid !== change.oldOid) {
            records.push(`${change.newMode} ${oid} ${relativePath}`);
        }
    }

    let patch = '';
    if (patchPaths.size > 0) {
        // git matches every file against every pathspec, so when all changes need the patch, none is passed. The
        // bytes are the same: batches follow git's own byte order.
        const everything = patchPaths.size === new Set(changes.map(change => change.relativePath)).size;
        const results = yield everything ? [TURN_GIT_FINGERPRINT_PATCH_ARGS]
            : chunkPaths([...patchPaths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), Number.MAX_SAFE_INTEGER)
                .map(batch => ['--literal-pathspecs', ...TURN_GIT_FINGERPRINT_PATCH_ARGS, ...batch]);
        for (const result of results) {
            const text = output(result);
            if (text === undefined || patch.length + text.length > WORKTREE_FINGERPRINT_MAX_BUFFER) {
                return undefined;
            }
            patch += text;
        }
    }
    return { records: records.sort(), patch, untrackedOids: contentOids.slice(unread.length) };
}

/**
 * Hash of HEAD, the tracked changes and the untracked files, without changing the index. `undefined` when
 * git fails or a byte budget is exceeded, so callers use the porcelain baseline instead. When `baseline` was
 * stored in the previous format, the result is computed in that format so the two can be compared.
 */
function* fingerprintSteps(cwd: string, cache: QaapUntrackedHashCache, baseline: string | undefined): GitSteps<string | undefined> {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
        return undefined;
    }
    const legacy = baseline !== undefined && !baseline.startsWith(WORKTREE_FINGERPRINT_PREFIX);
    const results = yield [
        TURN_GIT_FINGERPRINT_HEAD_ARGS,
        legacy ? TURN_GIT_FINGERPRINT_PATCH_ARGS : TURN_GIT_FINGERPRINT_DIFF_ARGS,
        TURN_GIT_FINGERPRINT_UNTRACKED_ARGS,
    ];
    const [head, diff, untracked] = results.map(output);
    if (head === undefined || diff === undefined || untracked === undefined) {
        return undefined;
    }
    const root = path.resolve(cwd);
    const oidLength = head.trim().length;
    const scanStartedAt = cache.now();
    const scan = scanUntracked(root, untracked, cache, scanStartedAt);
    if (!scan) {
        return undefined;
    }
    const hash = createHash('sha256');
    hash.update('head\0').update(head);
    let oids: readonly string[] | undefined;
    if (legacy) {
        hash.update('\0diff\0').update(diff);
        oids = yield* blobIds(root, scan.files, oidLength, cache);
    } else {
        const changes = parseRawDiff(diff);
        const digest = changes && (yield* trackedDigest(root, changes, scan.files, oidLength, cache, scanStartedAt));
        if (!digest) {
            return undefined;
        }
        hash.update('\0tracked\0').update(digest.records.join('\0')).update('\0patch\0').update(digest.patch);
        oids = digest.untrackedOids;
    }
    if (oids === undefined) {
        return undefined;
    }
    hash.update('\0untracked\0');
    for (const part of scan.header) {
        hash.update(part);
    }
    for (let offset = 0; offset < oids.length; offset += WORKTREE_FINGERPRINT_HASH_BATCH_SIZE) {
        // Same bytes as one `git hash-object` run per batch of files.
        const contentHashes = oids.slice(offset, offset + WORKTREE_FINGERPRINT_HASH_BATCH_SIZE).map(oid => `${oid}\n`).join('');
        hash.update('content\0').update(contentHashes).update('\0');
    }
    const digestHex = hash.digest('hex');
    return legacy ? digestHex : `${WORKTREE_FINGERPRINT_PREFIX}${digestHex}`;
}
