// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapGitChangesResponse } from '@theia/qaap-shared-core/lib/common/qaap-git-review';

/**
 * What the composer knows about a task's "Push & create PR" action, read from the backend `/changes` response
 * (its working tree plus the `prReadiness` verdict). Cached per conversation.
 */
export interface StickyComposerPushCreatePrState {
    /** The working tree has no uncommitted changes. */
    readonly clean: boolean;
    /** Backend verdict: a non-default branch that is ahead of the default branch by at least one commit. */
    readonly canCreatePr: boolean;
    /** When this state was read (`Date.now()`); older than {@link STICKY_COMPOSER_PUSH_CREATE_PR_TTL_MS} is read again. */
    readonly readAt?: number;
    /**
     * The conversation's `updatedAt` (server clock) when this state was read: a later `updatedAt` (the agent committed,
     * a turn ended) makes it stale. Compared only with other `updatedAt` values, never with the local clock.
     */
    readonly conversationUpdatedAt?: number;
}

/**
 * How long a read state is reused. Commits made in the IDE or a terminal, and a failed read, show up within this
 * window instead of only after a reload, at the cost of one `/changes` request per open task and minute.
 */
export const STICKY_COMPOSER_PUSH_CREATE_PR_TTL_MS = 60_000;

/**
 * True when the cached state is missing, old enough to read again, or read before the conversation's last change
 * (`conversationUpdatedAt` newer than the one recorded with the state): an agent that commits during its turn moves the
 * branch after the state was read, and an idle conversation re-renders too rarely for the minute-long TTL alone to
 * ever pick that up (the action then never appeared).
 */
export function isStickyComposerPushCreatePrStateStale(state: StickyComposerPushCreatePrState | undefined, now: number,
    conversationUpdatedAt?: number): boolean {
    return !state || state.readAt === undefined || now - state.readAt >= STICKY_COMPOSER_PUSH_CREATE_PR_TTL_MS
        || (conversationUpdatedAt !== undefined && conversationUpdatedAt > (state.conversationUpdatedAt ?? 0));
}

/** Reads the push state from a `/changes` response. A response without readiness never offers the action. */
export function readStickyComposerPushCreatePrState(body: Pick<QaapGitChangesResponse, 'files' | 'prReadiness'>, readAt?: number,
    conversationUpdatedAt?: number): StickyComposerPushCreatePrState {
    return {
        clean: (body.files ?? []).length === 0,
        canCreatePr: body.prReadiness?.canCreatePr === true,
        ...(readAt !== undefined ? { readAt } : {}),
        ...(conversationUpdatedAt !== undefined ? { conversationUpdatedAt } : {}),
    };
}

/**
 * The persistent action appears only for a GitHub project whose working tree is clean and whose branch is
 * ahead of the default branch. Uncommitted changes keep the commit menu as the way to publish them.
 */
export function isStickyComposerPushCreatePrOffered(hasGithubProject: boolean, state: StickyComposerPushCreatePrState | undefined): boolean {
    return hasGithubProject && !!state && state.clean && state.canCreatePr;
}
