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
 * Where the blob id of the bytes on disk is not what git would compare (clean filters, `ident`, encodings,
 * CRLF conversion), and for symlinks, submodules and anything unusual, the patch of exactly those paths is
 * hashed, as before. Staged and unstaged edits of the same content give the same fingerprint.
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
/** Upper bound of path bytes in one command line. */
const PATH_ARGS_MAX_BYTES = 64 * 1024;

/** Values of `core.autocrlf` that switch it off; anything else may convert. */
const GIT_FALSE = ['', 'false', 'no', 'off', '0'];

const ATTRIBUTE_NAMES = ['filter', 'ident', 'working-tree-encoding', 'text', 'eol', 'crlf'];

export type QaapGitReadResult = Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'error'>;

/** A batch of independent git calls; the driver answers with one result per call, in order. */
type GitSteps<T> = Generator<readonly (readonly string[])[], T, readonly QaapGitReadResult[]>;

export interface QaapFingerprintCaches {
    /** `hash-object --no-filters` results. */
    readonly content: QaapUntrackedHashCache;
    /** `hash-object` results with conversion, keyed also by the attributes that decide the conversion. */
    readonly converted: QaapUntrackedHashCache;
}

const sharedCaches: QaapFingerprintCaches = { content: new QaapUntrackedHashCache(), converted: new QaapUntrackedHashCache() };

export function worktreeFingerprintCaches(content?: QaapUntrackedHashCache): QaapFingerprintCaches {
    return content ? { content, converted: new QaapUntrackedHashCache(content.maxEntries, content.now) } : sharedCaches;
}

export function runWorktreeFingerprintSync(
    cwd: string,
    gitRead: (args: readonly string[]) => QaapGitReadResult,
    caches: QaapFingerprintCaches,
    baseline?: string,
): string | undefined {
    const steps = fingerprintSteps(cwd, caches, baseline);
    let step = steps.next();
    while (!step.done) {
        step = steps.next(step.value.map(gitRead));
    }
    return step.value;
}

export async function runWorktreeFingerprintAsync(
    cwd: string,
    gitRead: (args: readonly string[]) => Promise<QaapGitReadResult>,
    caches: QaapFingerprintCaches,
    baseline?: string,
): Promise<string | undefined> {
    const steps = fingerprintSteps(cwd, caches, baseline);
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
    root: string, files: readonly HashedFile[], oidLength: number, cache: QaapUntrackedHashCache, hashArgs: readonly string[],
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
    const batches: number[][] = [];
    for (let offset = 0; offset < misses.length; offset += WORKTREE_FINGERPRINT_HASH_BATCH_SIZE) {
        batches.push(misses.slice(offset, offset + WORKTREE_FINGERPRINT_HASH_BATCH_SIZE));
    }
    if (batches.length > 0) {
        const results = yield batches.map(batch => [...hashArgs, '--', ...batch.map(index => files[index].relativePath)]);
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

/** Whether git may store something other than the bytes on disk for a file with these attributes. */
function conversionOf(attributes: Attributes, autocrlf: string): 'none' | 'line-endings' | 'driver' {
    const set = (name: string) => {
        const value = attributes[name];
        return value !== undefined && value !== 'unspecified' && value !== 'unset';
    };
    if (set('filter') || set('ident') || set('working-tree-encoding')) {
        return 'driver';
    }
    if (attributes.text === 'unset' || attributes.crlf === 'unset') {
        return 'none';
    }
    return set('text') || set('eol') || set('crlf') || !GIT_FALSE.includes(autocrlf) ? 'line-endings' : 'none';
}

interface TrackedDigest {
    /** One `mode oid path` record per changed path that needs no patch. */
    readonly records: string[];
    readonly patch: string;
    readonly untrackedOids: readonly string[];
}

function* trackedDigest(
    root: string, changes: readonly TrackedChange[], untracked: readonly HashedFile[], oidLength: number,
    caches: QaapFingerprintCaches, scanStartedAt: number,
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
            change, relativePath, signature: untrackedStatSignature(stat), settled: caches.content.isSettled(stat, scanStartedAt),
        });
    }

    const lineEndingFiles: HashedFile[] = [];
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
            const conversion = conversionOf(entry, autocrlf);
            if (conversion === 'driver') {
                patchPaths.add(candidate.relativePath);
                continue;
            }
            hashable.push(candidate);
            if (conversion === 'line-endings') {
                const context = `${autocrlf}:${entry.text}:${entry.eol}:${entry.crlf}`;
                lineEndingFiles.push({ ...candidate, signature: `${candidate.signature}:${context}` });
            }
        }
    }

    // git has already named the content of a staged entry; only files that may convert need their bytes hashed.
    const zero = '0'.repeat(oidLength);
    const mayConvert = new Set(lineEndingFiles.map(file => file.relativePath));
    const unread = hashable.filter(file => file.change.newOid === zero || mayConvert.has(file.relativePath));
    // One scan for tracked and untracked files: the cache replaces a directory's entries as a whole.
    const contentOids = yield* blobIds(root, [...unread, ...untracked], oidLength, caches.content, ['hash-object', '--no-filters']);
    const convertedOids = yield* blobIds(root, lineEndingFiles, oidLength, caches.converted, ['-c', 'core.safecrlf=false', 'hash-object']);
    if (contentOids === undefined || convertedOids === undefined) {
        return undefined;
    }
    const contentByPath = new Map(unread.map((file, index) => [file.relativePath, contentOids[index]]));
    lineEndingFiles.forEach(({ relativePath }, index) => {
        if (convertedOids[index] !== contentByPath.get(relativePath)) {
            patchPaths.add(relativePath);
        }
    });
    for (const { relativePath, change } of hashable) {
        if (patchPaths.has(relativePath)) {
            continue;
        }
        const oid = change.newOid === zero ? contentByPath.get(relativePath)! : change.newOid;
        // An entry identical to HEAD (unmerged, or staged and then put back) is not a change.
        if (change.status === 'A' || change.newMode !== change.oldMode || oid !== change.oldOid) {
            records.push(`${change.newMode} ${oid} ${relativePath}`);
        }
    }

    let patch = '';
    if (patchPaths.size > 0) {
        const results = yield chunkPaths([...patchPaths].sort(), Number.MAX_SAFE_INTEGER)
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
function* fingerprintSteps(cwd: string, caches: QaapFingerprintCaches, baseline: string | undefined): GitSteps<string | undefined> {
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
    const scanStartedAt = caches.content.now();
    const scan = scanUntracked(root, untracked, caches.content, scanStartedAt);
    if (!scan) {
        return undefined;
    }
    const hash = createHash('sha256');
    hash.update('head\0').update(head);
    let oids: readonly string[] | undefined;
    if (legacy) {
        hash.update('\0diff\0').update(diff);
        oids = yield* blobIds(root, scan.files, oidLength, caches.content, ['hash-object', '--no-filters']);
    } else {
        const changes = parseRawDiff(diff);
        const digest = changes && (yield* trackedDigest(root, changes, scan.files, oidLength, caches, scanStartedAt));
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
