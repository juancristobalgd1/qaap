// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { safeUserIdSegment } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import type { QaapGitWorktreeRetentionDays } from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The worktree directory segment of a conversation without an owner (see `tenantWorktreePath`). */
export const QAAP_ANONYMOUS_WORKTREE_SEGMENT = '__anonymous__';

/**
 * `QAAP_WORKTREE_GC_DAYS`, the master switch of the worktree GC: unset means 7 days, `0` (or an invalid value) means the
 * GC is off and user preferences are ignored.
 */
export function resolveQaapWorktreeGcDays(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.QAAP_WORKTREE_GC_DAYS?.trim();
    const days = raw === undefined || raw === '' ? 7 : Number(raw);
    return Number.isFinite(days) && days > 0 ? days : 0;
}

/**
 * The age in ms a worktree must reach before the GC may collect it, for a tenant whose user chose `userDays`
 * (`undefined` = no choice). A preference can only keep worktrees longer: `never` is infinite, otherwise the longer of
 * the server's days and the user's days.
 */
export function effectiveQaapWorktreeMaxAgeMs(envDays: number, userDays: QaapGitWorktreeRetentionDays | undefined): number {
    if (userDays === undefined) {
        return envDays * DAY_MS;
    }
    if (userDays === 0) {
        return Number.POSITIVE_INFINITY;
    }
    return Math.max(envDays, userDays) * DAY_MS;
}

/**
 * The retention per worktree directory segment (`safeUserIdSegment(login)`, or the anonymous segment). Several logins
 * that share a segment keep the longest retention, and `never` beats any number of days.
 */
export function worktreeRetentionBySegment(
    entries: readonly { readonly login: string | undefined; readonly days: QaapGitWorktreeRetentionDays }[],
): Map<string, QaapGitWorktreeRetentionDays> {
    const bySegment = new Map<string, QaapGitWorktreeRetentionDays>();
    for (const entry of entries) {
        const login = entry.login?.trim();
        const segment = login ? safeUserIdSegment(login) : QAAP_ANONYMOUS_WORKTREE_SEGMENT;
        const current = bySegment.get(segment);
        if (current === undefined) {
            bySegment.set(segment, entry.days);
        } else {
            const longer = current === 0 || entry.days === 0 ? 0 : Math.max(current, entry.days);
            bySegment.set(segment, longer as QaapGitWorktreeRetentionDays);
        }
    }
    return bySegment;
}
