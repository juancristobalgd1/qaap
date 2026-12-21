// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapDefaultBranchSyncState } from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';

/** Facts gathered by the sync service; {@link decideDefaultBranchSyncState} turns them into a state. */
export interface QaapDefaultBranchSyncDecisionInput {
    readonly hasRemote: boolean;
    /** Short name of the default branch (`master`), when it could be determined. */
    readonly defaultBranch?: string;
    readonly localExists: boolean;
    /**
     * Whether a remote-tracking ref for the default branch exists. Defaults to `true`. When it does not
     * (never fetched, or the fetch failed) there is nothing to compare against.
     */
    readonly remoteRefExists?: boolean;
    readonly behind: number;
    readonly ahead: number;
    /** Worktree path that has the local default branch checked out, if any. */
    readonly checkedOutIn?: string;
    /** That worktree has uncommitted changes to tracked files. */
    readonly dirty: boolean;
    /** An agent turn is running in that worktree. */
    readonly busy: boolean;
    /**
     * The last fetch failed. The counts are then computed from the last known remote-tracking ref (a stale but
     * valid comparison): `fetch-failed` is reported only when there is no remote-tracking ref at all.
     */
    readonly fetchFailed: boolean;
}

/** One entry of `git worktree list --porcelain`. */
export interface QaapWorktreeListEntry {
    readonly path: string;
    /** Full ref the worktree has checked out (`refs/heads/master`); absent when detached or bare. */
    readonly branchRef?: string;
    readonly bare?: boolean;
    /** The path lies outside every tenant mount: its backend path is unknown, so it is never touched. */
    readonly foreign?: boolean;
}

/**
 * Maps the paths git printed inside a tenant worker (`/workspace/...`) back to backend paths, the inverse of
 * `QaapDockerOrchestrator.toContainerPath`. `pairs` are host root → worker mount; the longest mount wins (the
 * worktrees/parallel mounts nest under `/workspace`). A path under no mount keeps its worker path and is marked
 * `foreign`. Without pairs (git ran on the host) the entries are returned unchanged.
 */
export function translateWorkerWorktreeEntries(entries: readonly QaapWorktreeListEntry[],
    pairs: ReadonlyArray<{ root: string; mount: string }> | undefined): QaapWorktreeListEntry[] {
    if (!pairs || pairs.length === 0) {
        return [...entries];
    }
    const ordered = [...pairs].sort((a, b) => b.mount.length - a.mount.length);
    return entries.map(entry => {
        const normalized = entry.path.replace(/\\/g, '/').replace(/\/$/, '');
        for (const pair of ordered) {
            if (normalized === pair.mount) {
                return { ...entry, path: pair.root };
            }
            if (normalized.startsWith(`${pair.mount}/`)) {
                return { ...entry, path: `${pair.root}/${normalized.slice(pair.mount.length + 1)}` };
            }
        }
        return { ...entry, foreign: true };
    });
}

/**
 * Decides the state of the local default branch. Order matters: `up-to-date` wins over local-only commits
 * (nothing to pull), `diverged` over `dirty`/`busy` (never synced anyway), and `dirty`/`busy` only matter when the
 * branch is checked out somewhere (an unchecked-out branch moves with `update-ref`, which touches no working tree).
 */
export function decideDefaultBranchSyncState(input: QaapDefaultBranchSyncDecisionInput): QaapDefaultBranchSyncState {
    if (!input.hasRemote) {
        return 'no-remote';
    }
    if (!input.defaultBranch) {
        return 'no-default-branch';
    }
    if (input.remoteRefExists === false) {
        return input.fetchFailed ? 'fetch-failed' : 'no-default-branch';
    }
    if (!input.localExists) {
        return 'no-local-branch';
    }
    if (input.behind <= 0) {
        return 'up-to-date';
    }
    if (input.ahead > 0) {
        return 'diverged';
    }
    if (input.checkedOutIn) {
        if (input.dirty) {
            return 'dirty';
        }
        if (input.busy) {
            return 'busy';
        }
    }
    return 'behind';
}

/** Parses `git worktree list --porcelain` (LF or CRLF); the first entry is the main worktree. */
export function parseWorktreeListPorcelain(output: string): QaapWorktreeListEntry[] {
    const entries: QaapWorktreeListEntry[] = [];
    let current: { path: string; branchRef?: string; bare?: boolean } | undefined;
    for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) {
            if (current) {
                entries.push(current);
                current = undefined;
            }
            continue;
        }
        if (line.startsWith('worktree ')) {
            if (current) {
                entries.push(current);
            }
            current = { path: line.slice('worktree '.length) };
        } else if (current && line.startsWith('branch ')) {
            current.branchRef = line.slice('branch '.length);
        } else if (current && line === 'bare') {
            current.bare = true;
        }
    }
    if (current) {
        entries.push(current);
    }
    return entries;
}

/** The worktree that has `branchRef` (`refs/heads/<name>`) checked out, if any. */
export function findWorktreeForBranch(entries: readonly QaapWorktreeListEntry[], branchRef: string): QaapWorktreeListEntry | undefined {
    return entries.find(entry => entry.branchRef === branchRef);
}
