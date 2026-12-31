// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_GIT_REVIEW_API_PATH, type QaapGitBranchesResponse } from '../common/qaap-git-review';

const liveBranches = new Map<string, string>();

/**
 * The branch a task's worktree is on now, by worktree path. A task stores the branch it was created with, which
 * merging and cleaning up its worktree rely on; after a rename in the IDE or a terminal only git knows the real one.
 * Frontend memory only: until a read lands, the stored branch is shown.
 */
export namespace QaapLiveTaskBranch {
    /** Records the branch git reported for `cwd`. No branch (a detached HEAD) keeps the last known one. */
    export function publish(cwd: string, branch: string | undefined): void {
        if (branch) {
            liveBranches.set(cwd, branch);
        }
    }

    export function resolve(cwd: string | undefined): string | undefined {
        return cwd ? liveBranches.get(cwd) : undefined;
    }

    /** Asks git for the branch of `cwd` and resolves to what is known then. Never rejects: a removed worktree keeps the last one. */
    export async function refresh(cwd: string): Promise<string | undefined> {
        try {
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/branches?root=${encodeURIComponent(cwd)}`, { credentials: 'include' });
            if (response.ok) {
                publish(cwd, (await response.json() as QaapGitBranchesResponse).current);
            }
        } catch {
            // Offline or signed out: the stored branch stays.
        }
        return resolve(cwd);
    }
}
