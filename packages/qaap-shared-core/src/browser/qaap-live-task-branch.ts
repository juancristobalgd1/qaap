// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter } from '@theia/core/lib/common/event';
import { QAAP_GIT_REVIEW_API_PATH, type QaapGitBranchesResponse } from '../common/qaap-git-review';

const liveBranches = new Map<string, string>();
const changeEmitter = new Emitter<string>();

/**
 * The branch a task's worktree is on now, by worktree path. A task stores the branch it was created with, which
 * merging and cleaning up its worktree rely on; after a rename in the IDE or a terminal only git knows the real one.
 * Frontend memory only: until a read lands, the stored branch is shown.
 */
export namespace QaapLiveTaskBranch {
    /** Records the branch git reported for `cwd`. No branch (a detached HEAD) keeps the last known one. */
    export function publish(cwd: string, branch: string | undefined): void {
        if (branch && liveBranches.get(cwd) !== branch) {
            liveBranches.set(cwd, branch);
            changeEmitter.fire(cwd);
        }
    }

    export function resolve(cwd: string | undefined): string | undefined {
        return cwd ? liveBranches.get(cwd) : undefined;
    }

    /** Asks git for the branch of `cwd`. Never throws: a removed worktree keeps showing what is known. */
    export async function refresh(cwd: string): Promise<void> {
        try {
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/branches?root=${encodeURIComponent(cwd)}`, { credentials: 'include' });
            if (response.ok) {
                publish(cwd, (await response.json() as QaapGitBranchesResponse).current);
            }
        } catch {
            // Offline or signed out: the stored branch stays.
        }
    }

    /** Calls `render` when the branch of `cwd` changes, until disposed or `element` has left the DOM. */
    export function bind(element: { readonly isConnected: boolean }, cwd: string, render: (branch: string) => void): Disposable {
        const subscription = changeEmitter.event(changed => {
            if (!element.isConnected) {
                subscription.dispose();
                return;
            }
            const branch = liveBranches.get(cwd);
            if (changed === cwd && branch) {
                render(branch);
            }
        });
        return subscription;
    }
}
