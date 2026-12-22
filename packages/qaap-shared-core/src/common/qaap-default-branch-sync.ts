// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * "Keep <default branch> up to date" contract (implemented in `@theia/qaap-cloud-workspace`).
 *
 * The backend fetches `origin/<default>` without touching any working tree and fast-forwards the
 * LOCAL default branch only when that is provably safe (see {@link QaapDefaultBranchSyncState}).
 * AI diffs and task PRs compare against the default branch, so a stale local copy skews them.
 */
export const QAAP_DEFAULT_BRANCH_SYNC_API_PATH = '/qaap/api/default-branch-sync';

/** `POST {path}/status` — fetch (throttled) and report how far the local default branch lags. */
export const QAAP_DEFAULT_BRANCH_SYNC_STATUS_PATH = `${QAAP_DEFAULT_BRANCH_SYNC_API_PATH}/status`;
/** `POST {path}/sync` — fetch, then fast-forward the local default branch when safe. */
export const QAAP_DEFAULT_BRANCH_SYNC_RUN_PATH = `${QAAP_DEFAULT_BRANCH_SYNC_API_PATH}/sync`;
/** `POST {path}/preference` — update the per-user, per-project preference (auto-sync, snooze). */
export const QAAP_DEFAULT_BRANCH_SYNC_PREFERENCE_PATH = `${QAAP_DEFAULT_BRANCH_SYNC_API_PATH}/preference`;
/** `GET {path}/preferences` — every per-project preference of the signed-in user (Settings list). */
export const QAAP_DEFAULT_BRANCH_SYNC_PREFERENCES_PATH = `${QAAP_DEFAULT_BRANCH_SYNC_API_PATH}/preferences`;

/** `POST {path}/global` — body `{ autoSyncAll }`: the per-user "Keep all projects up to date" switch (no cwd). */
export const QAAP_DEFAULT_BRANCH_SYNC_GLOBAL_PATH = `${QAAP_DEFAULT_BRANCH_SYNC_API_PATH}/global`;

/** Minimum commits behind before the notice is offered. */
export const QAAP_DEFAULT_BRANCH_SYNC_NOTICE_THRESHOLD = 1;
/** "Not now" / × hides the notice for this long (per user and project). */
export const QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS = 24 * 60 * 60 * 1000;
/** Background cadence while the project is open and auto-sync is on. */
export const QAAP_DEFAULT_BRANCH_SYNC_INTERVAL_MS = 15 * 60 * 1000;
/** The backend reuses a fetch younger than this instead of hitting the remote again. */
export const QAAP_DEFAULT_BRANCH_SYNC_FETCH_TTL_MS = 60 * 1000;

/**
 * - `up-to-date`: local default branch equals `origin/<default>` (or is ahead with nothing to pull — see `diverged`).
 * - `behind`: fast-forward possible and safe right now.
 * - `diverged`: local default branch has commits that are not on the remote; never synced.
 * - `dirty`: the default branch is checked out in a worktree with uncommitted tracked changes.
 * - `busy`: an agent turn is running in the worktree that has the default branch checked out.
 * - `no-remote` / `no-default-branch` / `no-local-branch`: nothing to compare (no notice).
 * - `fetch-failed`: the remote could not be reached; the counts are from the last known remote ref.
 * - `unavailable`: not a git repository or the cwd was rejected.
 */
export type QaapDefaultBranchSyncState =
    | 'up-to-date'
    | 'behind'
    | 'diverged'
    | 'dirty'
    | 'busy'
    | 'no-remote'
    | 'no-default-branch'
    | 'no-local-branch'
    | 'fetch-failed'
    | 'unavailable';

export interface QaapDefaultBranchSyncRequest {
    /** Project cwd as the Work Hub knows it (validated server-side with the ownership guard). */
    readonly cwd: string;
}

export interface QaapDefaultBranchSyncStatus {
    readonly state: QaapDefaultBranchSyncState;
    /** Short name, e.g. `master`. */
    readonly defaultBranch?: string;
    /** Commits on `origin/<default>` not on the local default branch. */
    readonly behind: number;
    /** Commits on the local default branch not on `origin/<default>`. */
    readonly ahead: number;
    /** Worktree path where the default branch is checked out, if any (may differ from cwd). */
    readonly checkedOutIn?: string;
    /** Folder name of the source project (its main worktree), whatever worktree `cwd` or the default branch is in. */
    readonly projectLabel?: string;
    /** True when the last call fast-forwarded the branch. */
    readonly synced?: boolean;
    /** Commits applied by that fast-forward. */
    readonly syncedCommits?: number;
    readonly preference: QaapDefaultBranchSyncPreference;
    /** The user's global "Keep all projects up to date" switch (default on). */
    readonly autoSyncAll: boolean;
}

export interface QaapDefaultBranchSyncPreference {
    /** Explicit per-project override of the global switch. Absent = follow `autoSyncAll`. */
    readonly autoSync?: boolean;
    /** Epoch ms until which the notice stays hidden ("Not now"). */
    readonly snoozedUntil?: number;
}

export interface QaapDefaultBranchSyncPreferenceUpdate extends QaapDefaultBranchSyncRequest {
    readonly autoSync?: boolean;
    /** `true` removes the explicit per-project override (the project follows the global switch again). */
    readonly resetAutoSync?: true;
    /** `true` snoozes for {@link QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS}; `false` clears the snooze. */
    readonly snooze?: boolean;
}

export interface QaapDefaultBranchSyncPreferenceEntry extends QaapDefaultBranchSyncPreference {
    /** Canonical project identity (e.g. `github:owner/repo` or a normalized path). */
    readonly projectKey: string;
    /** Human label for Settings (e.g. `owner/repo`). */
    readonly label: string;
    /** Last cwd seen for this project (used by Settings to toggle it). */
    readonly cwd: string;
}

export interface QaapDefaultBranchSyncPreferencesResponse {
    readonly projects: QaapDefaultBranchSyncPreferenceEntry[];
    /** The user's global "Keep all projects up to date" switch (default on). */
    readonly autoSyncAll: boolean;
}

/** Body of `POST {path}/global`. */
export interface QaapDefaultBranchSyncGlobalUpdate {
    readonly autoSyncAll: boolean;
}

/** Whether a project is kept up to date: its explicit override, else the global switch (on when never set). */
export function effectiveDefaultBranchAutoSync(preference: QaapDefaultBranchSyncPreference, autoSyncAll: boolean | undefined): boolean {
    return preference.autoSync ?? autoSyncAll ?? true;
}

/**
 * Whether the floating notice should be offered: only when the project is NOT kept up to date (the user turned the
 * global switch off), has no explicit choice, is not snoozed and is behind by the threshold.
 */
export function shouldOfferDefaultBranchSyncNotice(status: QaapDefaultBranchSyncStatus | undefined, now: number): boolean {
    if (!status || status.state !== 'behind' || status.behind < QAAP_DEFAULT_BRANCH_SYNC_NOTICE_THRESHOLD) {
        return false;
    }
    if (effectiveDefaultBranchAutoSync(status.preference, status.autoSyncAll) || status.preference.autoSync !== undefined) {
        return false;
    }
    return !(status.preference.snoozedUntil && status.preference.snoozedUntil > now);
}
