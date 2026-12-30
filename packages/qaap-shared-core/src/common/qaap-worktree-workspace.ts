// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapProjectRemovalIdentity } from './qaap-project-removal-identity';

/**
 * A task worktree opened as the IDE's workspace is still its source repository to Work Hub (one repository = one
 * card). The path alone does not name that repository, so this tab remembers it when it opens the worktree.
 */

/** sessionStorage key: `{ worktree folder: source repository folder }` of the worktrees this tab opened. */
export const QAAP_WORKTREE_ORIGINS_KEY = 'qaap.workHub.worktreeOrigins';

/** True for a folder in a task worktree, whichever `qaap-worktrees` root holds it. */
export function isQaapTaskWorktreeCwd(cwd: string | undefined): boolean {
    return !!qaapProjectRemovalIdentity(cwd)?.startsWith('worktree:');
}

export function rememberQaapWorktreeOrigin(worktreeCwd: string, originCwd: string): void {
    try {
        const origins = readOrigins();
        origins[originKey(worktreeCwd)] = originCwd;
        window.sessionStorage.setItem(QAAP_WORKTREE_ORIGINS_KEY, JSON.stringify(origins));
    } catch {
        // Storage unavailable: Work Hub falls back to its pinned or first project.
    }
}

/** Source repository folder of an opened worktree, or undefined when `cwd` is not one this tab opened. */
export function readQaapWorktreeOrigin(cwd: string | undefined): string | undefined {
    return cwd ? readOrigins()[originKey(cwd)] : undefined;
}

function readOrigins(): Record<string, string> {
    try {
        const parsed = JSON.parse(window.sessionStorage.getItem(QAAP_WORKTREE_ORIGINS_KEY) ?? '{}') as unknown;
        return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {};
    } catch {
        return {};
    }
}

/** One key for a filesystem path (`C:\a`) and the path of its file URI (`/c:/a`). */
function originKey(cwd: string): string {
    return cwd.replace(/\\/g, '/').replace(/\/+$/, '').replace(/^\/?([a-z]):/i, (_match, drive: string) => `${drive.toLowerCase()}:`);
}
