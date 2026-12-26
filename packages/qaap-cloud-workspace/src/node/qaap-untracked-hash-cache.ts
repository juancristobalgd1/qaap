// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { BigIntStats } from 'fs';

/**
 * A file changed this recently before being hashed is not cached: a second write in the same timestamp tick
 * would leave size, mtime and ctime unchanged (git's "racy git" case). Wide enough for one second timestamps.
 */
export const QAAP_UNTRACKED_HASH_RACY_WINDOW_MS = 2000;
/** Upper bound of cached files over all worktrees. */
export const QAAP_UNTRACKED_HASH_CACHE_MAX_ENTRIES = 100_000;

export interface QaapUntrackedHashEntry {
    /** {@link untrackedStatSignature} of the file when `oid` was computed. */
    readonly signature: string;
    readonly oid: string;
}

/** Everything that changes when a file's content can have changed; ctime cannot be set back by a program. */
export function untrackedStatSignature(stat: BigIntStats): string {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
}

/**
 * `git hash-object --no-filters` results of untracked files, per worktree directory and relative path.
 *
 * A worktree's entries are replaced as a whole after each scan, so deleted files drop out and a repository larger
 * than the limit keeps the part that fits instead of evicting everything on every pass. Whole worktrees are
 * evicted least recently scanned first. Keys are absolute directories, so one user's entries never answer for
 * another user's files.
 */
export class QaapUntrackedHashCache {

    protected readonly roots = new Map<string, ReadonlyMap<string, QaapUntrackedHashEntry>>();
    protected count = 0;

    constructor(
        readonly maxEntries: number = QAAP_UNTRACKED_HASH_CACHE_MAX_ENTRIES,
        readonly now: () => number = () => Date.now(),
    ) { }

    get size(): number {
        return this.count;
    }

    entries(root: string): ReadonlyMap<string, QaapUntrackedHashEntry> | undefined {
        return this.roots.get(root);
    }

    /** `false` while the file is too fresh to trust its timestamps (see {@link QAAP_UNTRACKED_HASH_RACY_WINDOW_MS}). */
    isSettled(stat: BigIntStats, scanStartedAtMs: number): boolean {
        const bound = BigInt(scanStartedAtMs - QAAP_UNTRACKED_HASH_RACY_WINDOW_MS) * BigInt(1_000_000);
        return stat.mtimeNs < bound && stat.ctimeNs < bound;
    }

    replace(root: string, entries: ReadonlyMap<string, QaapUntrackedHashEntry>): void {
        this.delete(root);
        if (entries.size === 0) {
            return;
        }
        const kept = entries.size > this.maxEntries ? new Map([...entries].slice(0, this.maxEntries)) : entries;
        this.roots.set(root, kept);
        this.count += kept.size;
        for (const oldest of this.roots.keys()) {
            if (this.count <= this.maxEntries) {
                break;
            }
            this.delete(oldest);
        }
    }

    protected delete(root: string): void {
        this.count -= this.roots.get(root)?.size ?? 0;
        this.roots.delete(root);
    }
}
