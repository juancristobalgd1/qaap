// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';

/** Maximum number of files expanded together by the Agent Changes expansion budget. */
export const MAX_AUTO_EXPANDED_FILES = 10;

/** Maximum cumulative changed lines (`adds + dels`) expanded together by the budget. */
export const MAX_AUTO_EXPANDED_LINES = 600;

export interface QaapReviewExpansionBudget {
    maxFiles?: number;
    maxLines?: number;
}

/**
 * Selects files in order until adding the next file would exceed `maxFiles` or `maxLines`
 * (`adds + dels`). Always includes at least the first file so a single large file can still
 * be opened immediately.
 */
export function selectFilesWithinExpansionBudget(
    files: readonly QaapGitChangedFile[],
    budget?: QaapReviewExpansionBudget,
): string[] {
    const maxFiles = Math.max(1, budget?.maxFiles ?? MAX_AUTO_EXPANDED_FILES);
    const maxLines = Math.max(1, budget?.maxLines ?? MAX_AUTO_EXPANDED_LINES);
    const selected: string[] = [];
    let totalLines = 0;
    for (const file of files) {
        const fileLines = Math.max(0, file.adds) + Math.max(0, file.dels);
        if (selected.length > 0 && (selected.length >= maxFiles || totalLines + fileLines > maxLines)) {
            break;
        }
        selected.push(file.path);
        totalLines += fileLines;
    }
    return selected;
}

/**
 * Decide which file to (re)load after a refresh. Always returns the currently selected
 * file when it is still in the changes list so the diff is reloaded — not just when the
 * selection changes or no diff was loaded yet.
 */
export function selectFileAfterRefresh(
    files: readonly QaapGitChangedFile[],
    selectedPath: string | undefined,
): string | undefined {
    const stillThere = files.some(file => file.path === selectedPath);
    return stillThere ? selectedPath : files[0]?.path;
}

/**
 * Preserve explicit accordion choices, prune vanished files, and expand only the first by default.
 * `autoExpandFirst` is false once the user collapsed every file, so a refresh does not reopen one.
 */
export function reconcileExpandedReviewFiles(
    expandedPaths: Set<string>,
    files: readonly QaapGitChangedFile[],
    autoExpandFirst = true,
): void {
    const currentPaths = new Set(files.map(file => file.path));
    for (const path of expandedPaths) {
        if (!currentPaths.has(path)) {
            expandedPaths.delete(path);
        }
    }
    if (autoExpandFirst && expandedPaths.size === 0 && files[0]) {
        expandedPaths.add(files[0].path);
    }
}
