// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { COMPOSER_GIT_ACTION_ERROR_MAX_CHARS, type ComposerGitActionDisplayMetadata } from './qaap-composer-git-action-display';
import type { QaapGitCommitWorkflowAction } from './qaap-git-review';

/** Pure: the user-facing label of a git commit workflow action (the Commit card's title). */
export function resolveGitCommitWorkflowLabel(action: QaapGitCommitWorkflowAction): string {
    switch (action) {
        case 'create-branch-commit':
            return nls.localize('qaap/mobileProjects/createBranchAndCommit', 'Create Branch & Commit');
        case 'create-branch-commit-push':
            return nls.localize('qaap/mobileProjects/createBranchCommitPush', 'Create Branch, Commit & Push');
        case 'commit':
            return nls.localize('qaap/mobileProjects/commit', 'Commit');
        case 'commit-create-pr':
            return nls.localize('qaap/mobileProjects/commitCreatePr', 'Commit & Create PR');
        case 'commit-push':
        default:
            return nls.localize('qaap/mobileProjects/commitPush', 'Commit & Push');
    }
}

/** Facts of a finished commit workflow, as the server reports them. */
export interface QaapGitCommitActionFacts {
    readonly branch?: string;
    readonly stat?: { readonly files: number; readonly insertions: number; readonly deletions: number };
    readonly commitHash?: string;
    readonly commitMessage?: string;
    readonly error?: string;
}

/** Pure: the Commit card metadata for a git commit workflow action (composer and Review panel share it). */
export function buildGitCommitActionDisplayMetadata(
    action: QaapGitCommitWorkflowAction,
    status: ComposerGitActionDisplayMetadata['status'],
    facts: QaapGitCommitActionFacts = {},
): ComposerGitActionDisplayMetadata {
    return {
        action,
        label: resolveGitCommitWorkflowLabel(action),
        status,
        ...(facts.branch ? { branch: facts.branch } : {}),
        ...(facts.commitHash ? { commitHash: facts.commitHash } : {}),
        ...(facts.commitMessage ? { commitMessage: facts.commitMessage } : {}),
        ...(status === 'failed' && facts.error?.trim()
            ? { error: facts.error.trim().slice(0, COMPOSER_GIT_ACTION_ERROR_MAX_CHARS) }
            : {}),
        ...(facts.stat ? {
            files: facts.stat.files,
            insertions: facts.stat.insertions,
            deletions: facts.stat.deletions,
        } : {}),
    };
}

/** What to record in the conversation for a commit that just succeeded. */
export interface QaapRecordableGitCommitAction {
    readonly conversationId: string;
    readonly metadata: ComposerGitActionDisplayMetadata;
    readonly baselineCommit?: string;
}

/**
 * Pure decision: a Commit card is recorded only when the commit really happened (it has a hash) and the commit
 * belongs to a conversation. Without a hash (e.g. the plain `GIT_COMMIT` path) or without a conversation there is
 * nothing to record, so `undefined` is returned.
 */
export function buildRecordableGitCommitAction(input: {
    readonly action: QaapGitCommitWorkflowAction;
    readonly conversationId?: string;
    readonly result: QaapGitCommitActionFacts & { readonly baselineCommit?: string };
}): QaapRecordableGitCommitAction | undefined {
    const { action, conversationId, result } = input;
    if (!conversationId || !result.commitHash) {
        return undefined;
    }
    return {
        conversationId,
        metadata: buildGitCommitActionDisplayMetadata(action, 'completed', result),
        ...(result.baselineCommit ? { baselineCommit: result.baselineCommit } : {}),
    };
}
