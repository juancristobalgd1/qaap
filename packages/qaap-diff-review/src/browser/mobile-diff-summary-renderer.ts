// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// ─── Diff Summary Renderer (mobile) ──────────────────────────────────────────
//
// Renders the closing "files changed" / "line diff" summary card that caps
// the execution event timeline. Extracted from qaap-execution-event-timeline.ts.

import { attachMobileDiffHunkReview, type MobileDiffHunkReviewServices } from './mobile-diff-summary-hunk-review';
import { resolveQaapFileIconClasses } from '@theia/qaap-shared-core/lib/browser/qaap-file-theme-icon';
import { nls } from '@theia/core/lib/common/nls';
import { getFileIconClass } from '@theia/qaap-shared-core/lib/common/qaap-file-icon-utils';

export interface MobileDiffFileEntry {
    name: string;
    /** Repo-relative path; with {@link MobileDiffSummaryOptions.onOpenFile} the row opens it in Changes. */
    path?: string;
    /**
     * The full path the agent's tool reported (often absolute), used by per-hunk review. `path` may be shortened for
     * display; falls back to `path` when unset.
     */
    reviewPath?: string;
    type?: string;
    /** Lines added in this file, when known. */
    added?: number;
    /** Lines removed in this file, when known. */
    removed?: number;
}

/** Short language/type badge shown beside filenames in the files-changed card. */
export function resolveMobileDiffFileLanguageBadge(fileName: string): string | undefined {
    const base = fileName.includes('/') ? fileName.slice(fileName.lastIndexOf('/') + 1) : fileName;
    const dot = base.lastIndexOf('.');
    if (dot <= 0) {
        return undefined;
    }
    switch (base.slice(dot + 1).toLowerCase()) {
        case 'ts':
        case 'tsx':
            return 'TS';
        case 'js':
        case 'jsx':
        case 'mjs':
        case 'cjs':
            return 'JS';
        case 'css':
        case 'scss':
        case 'sass':
        case 'less':
            return '#';
        case 'json':
        case 'jsonc':
            return '{}';
        case 'md':
        case 'mdx':
            return 'MD';
        case 'html':
        case 'htm':
            return '<>';
        case 'py':
            return 'PY';
        case 'go':
            return 'GO';
        case 'rs':
            return 'RS';
        default:
            return undefined;
    }
}

/** Optional behaviour of the files-changed card. */
export interface MobileDiffSummaryOptions {
    /** Opens one file's change in the Changes (review) view. */
    readonly onOpenFile?: (path: string) => void;
    /** Per-hunk Keep / Reject under each file row (expand chevron). `scope` keys remembered state (the repo root). */
    readonly hunkReview?: { readonly scope: string; readonly services: MobileDiffHunkReviewServices };
    /**
     * The turn's own line totals, shown beside the title when the file rows do not add up to them (rows without
     * counts yet, or task-measured counts on a later turn). Never a second card or line.
     */
    readonly headerStats?: { readonly added: number; readonly removed: number };
}

/** "+N −M" beside a diff card's title; nothing when both are zero. */
function createMobileDiffSummaryHeaderStats(added: number, removed: number): HTMLElement | undefined {
    if (added <= 0 && removed <= 0) {
        return undefined;
    }
    const stats = document.createElement('span');
    stats.className = 'theia-mobile-diff-summary-header-stats';
    if (added > 0) {
        const stat = document.createElement('span');
        stat.className = 'theia-mobile-diff-summary-stat theia-mod-added';
        stat.textContent = `+${added}`;
        stats.append(stat);
    }
    if (removed > 0) {
        const stat = document.createElement('span');
        stat.className = 'theia-mobile-diff-summary-stat theia-mod-deleted';
        stat.textContent = `−${removed}`;
        stats.append(stat);
    }
    return stats;
}

/** The card's "Review" link (opens the whole list in Changes). */
function createMobileDiffSummaryReviewButton(onReview: () => void): HTMLButtonElement {
    const review = document.createElement('button');
    review.type = 'button';
    review.className = 'theia-mobile-diff-summary-review';
    review.textContent = nls.localize('qaap/mobileProjects/transcriptChangedFilesReview', 'Review');
    review.addEventListener('click', onReview);
    return review;
}

export function createMobileDiffSummaryElement(
    fileCount: number,
    _added: number,
    _modified: number,
    _deleted: number,
    files?: MobileDiffFileEntry[],
    onReview?: () => void,
    options: MobileDiffSummaryOptions = {},
): HTMLElement {
    const summary = document.createElement('div');
    summary.className = 'theia-mobile-diff-summary theia-mod-files';

    const header = document.createElement('div');
    header.className = 'theia-mobile-diff-summary-header';

    const title = document.createElement('span');
    title.className = 'theia-mobile-diff-summary-title';
    title.textContent = fileCount === 1
        ? nls.localize('qaap/mobileProjects/transcriptDiffSummaryOneFile', '1 File Changed')
        : nls.localize('qaap/mobileProjects/transcriptDiffSummaryFiles', '{0} Files Changed', String(fileCount));
    header.append(title);
    const headerStats = options.headerStats
        ? createMobileDiffSummaryHeaderStats(options.headerStats.added, options.headerStats.removed)
        : undefined;
    if (headerStats) {
        summary.classList.add('theia-mod-header-stats');
        header.append(headerStats);
    }

    if (onReview) {
        header.append(createMobileDiffSummaryReviewButton(onReview));
    }

    summary.append(header);

    if (files && files.length > 0) {
        const fileList = document.createElement('div');
        fileList.className = 'theia-mobile-diff-summary-files';
        for (const file of files.slice(0, 6)) {
            const row = document.createElement('div');
            row.className = 'theia-mobile-diff-summary-file';
            const main = document.createElement('span');
            main.className = 'theia-mobile-diff-summary-file-main';
            // The file-icon theme's icon when one is active (same icons as the explorer); otherwise the
            // language badge or the extension's codicon.
            const themedIcon = resolveQaapFileIconClasses(file.name);
            const badgeLabel = themedIcon.startsWith('codicon ') ? resolveMobileDiffFileLanguageBadge(file.name) : undefined;
            const fileIcon = document.createElement('span');
            if (!themedIcon.startsWith('codicon ')) {
                fileIcon.className = `${themedIcon} theia-mobile-diff-summary-file-icon`;
            } else if (badgeLabel) {
                fileIcon.className = 'theia-mobile-diff-summary-file-badge';
                fileIcon.textContent = badgeLabel;
            } else {
                fileIcon.className = `codicon ${getFileIconClass(file.name)} theia-mobile-diff-summary-file-icon`;
            }
            fileIcon.setAttribute('aria-hidden', 'true');
            const name = document.createElement('span');
            name.className = 'theia-mobile-diff-summary-file-name';
            name.textContent = file.name;
            name.title = file.path ?? file.name;
            main.append(fileIcon, name);
            row.append(main);

            const tail = document.createElement('span');
            tail.className = 'theia-mobile-diff-summary-file-tail';
            let hasStats = false;
            if (typeof file.added === 'number' && file.added > 0) {
                const addedStat = document.createElement('span');
                addedStat.className = 'theia-mobile-diff-summary-file-stat theia-mod-added';
                addedStat.textContent = `+${file.added}`;
                tail.append(addedStat);
                hasStats = true;
            }
            if (typeof file.removed === 'number' && file.removed > 0) {
                const removedStat = document.createElement('span');
                removedStat.className = 'theia-mobile-diff-summary-file-stat theia-mod-deleted';
                // Unicode minus matches composer / changed-files rows (+12 −3).
                removedStat.textContent = `−${file.removed}`;
                tail.append(removedStat);
                hasStats = true;
            }
            if (!hasStats && file.type) {
                const type = document.createElement('span');
                type.className = `theia-mobile-diff-summary-file-type theia-mod-${file.type}`;
                type.textContent = file.type === 'add'
                    ? nls.localize('qaap/mobileProjects/transcriptDiffFileAdded', 'added')
                    : file.type === 'delete'
                        ? nls.localize('qaap/mobileProjects/transcriptDiffFileDeleted', 'deleted')
                        : nls.localize('qaap/mobileProjects/transcriptDiffFileModified', 'modified');
                tail.append(type);
            }
            if (tail.childElementCount > 0) {
                row.append(tail);
            }
            const filePath = file.path ?? file.name;
            if (options.hunkReview) {
                // Per-hunk review: the whole row expands the file's hunks; the file name (and its icon)
                // opens the file in Changes, like a link. The row must be in the list first: the hunks
                // panel is inserted right after it.
                fileList.append(row);
                const review = attachMobileDiffHunkReview(row, file.reviewPath ?? filePath, options.hunkReview.scope,
                    options.hunkReview.services, filePath);
                row.classList.add('theia-mod-clickable', 'theia-mod-expandable');
                row.setAttribute('role', 'button');
                row.tabIndex = 0;
                const syncExpanded = (): void => row.setAttribute('aria-expanded', String(review.isOpen()));
                syncExpanded();
                const toggle = (event: Event): void => {
                    event.preventDefault();
                    review.toggle();
                    syncExpanded();
                };
                row.addEventListener('click', toggle);
                row.addEventListener('keydown', event => {
                    if (event.target === row && (event.key === 'Enter' || event.key === ' ')) {
                        toggle(event);
                    }
                });
                row.querySelector('.theia-mobile-diff-summary-hunk-toggle')?.addEventListener('click', syncExpanded);
                if (options.onOpenFile) {
                    const openLabel = nls.localize('qaap/mobileProjects/transcriptOpenFileInChanges', 'Open {0} in Changes', filePath);
                    main.classList.add('theia-mod-open-file');
                    main.setAttribute('role', 'link');
                    main.tabIndex = 0;
                    main.title = openLabel;
                    main.setAttribute('aria-label', openLabel);
                    const open = (event: Event): void => {
                        event.preventDefault();
                        event.stopPropagation();
                        options.onOpenFile?.(filePath);
                    };
                    main.addEventListener('click', open);
                    main.addEventListener('keydown', event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            open(event);
                        }
                    });
                }
                continue;
            }
            if (options.onOpenFile) {
                row.classList.add('theia-mod-clickable');
                row.setAttribute('role', 'button');
                row.tabIndex = 0;
                row.title = nls.localize('qaap/mobileProjects/transcriptOpenFileInChanges', 'Open {0} in Changes', filePath);
                const open = (event: Event): void => {
                    event.preventDefault();
                    event.stopPropagation();
                    options.onOpenFile?.(filePath);
                };
                row.addEventListener('click', open);
                row.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        open(event);
                    }
                });
            }
            fileList.append(row);
        }
        if (fileCount > 6) {
            const more = document.createElement('div');
            more.className = 'theia-mobile-diff-summary-more';
            more.textContent = nls.localize('qaap/mobileProjects/turnMoreFiles', '+{0} more', String(fileCount - 6));
            fileList.append(more);
        }
        summary.append(fileList);
    }

    return summary;
}

/**
 * The same card as {@link createMobileDiffSummaryElement} when a turn's line totals are known but not its files (a
 * harness that reported no paths): "Changes this turn  +N −M" with the Review link, and no file count, since claiming
 * "1 file changed" from line counts would be wrong.
 */
export function createMobileLineDiffSummaryElement(
    linesAdded: number,
    linesRemoved: number,
    onReview?: () => void,
): HTMLElement {
    const summary = document.createElement('div');
    summary.className = 'theia-mobile-diff-summary theia-mod-files theia-mod-lines theia-mod-header-stats';

    const header = document.createElement('div');
    header.className = 'theia-mobile-diff-summary-header';

    const title = document.createElement('span');
    title.className = 'theia-mobile-diff-summary-title';
    // Only ever built from one turn's own stats: the label says so, so it is never read as the task total.
    title.textContent = nls.localize('qaap/mobileProjects/turnDiffSummary', 'Changes this turn');
    header.append(title);

    const stats = createMobileDiffSummaryHeaderStats(linesAdded, linesRemoved);
    if (stats) {
        header.append(stats);
    }
    if (onReview) {
        header.append(createMobileDiffSummaryReviewButton(onReview));
    }

    summary.append(header);
    return summary;
}
