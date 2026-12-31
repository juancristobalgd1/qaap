// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_GIT_REVIEW_API_PATH,
    gitHunkChangeLines,
    gitHunkPatchLines,
    toGitReviewRepoRelativePath,
    type QaapGitFileDiffResponse,
    type QaapGitHunk,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';

/**
 * Per-hunk review inside the chat's "Changes this turn" card: expand a file, then Keep or Reject each hunk.
 * Keep only marks the hunk reviewed (the change is already on disk); Reject reverse-applies that hunk to the working
 * tree through `/discard-hunk`, located by its changed lines so a staged file never reverts the wrong hunk.
 */
export interface MobileDiffHunkReviewServices {
    readonly loadFileDiff: (file: string) => Promise<QaapGitFileDiffResponse>;
    readonly rejectHunk: (file: string, hunk: QaapGitHunk) => Promise<void>;
}

/**
 * A failed `/diff` request, with its HTTP status. `local` marks the 404 raised without a request (the file is outside
 * the turn's repository).
 */
export class MobileDiffHunkLoadError extends Error {
    constructor(readonly status: number, readonly local: boolean = false) {
        super(`diff failed (${status})`);
        this.name = 'MobileDiffHunkLoadError';
    }
}

/** Lines shown per hunk before "… N more lines". */
const HUNK_PREVIEW_MAX_LINES = 40;

/** Session memory so a re-rendered card keeps which files are open and which hunks were kept. */
const expandedFiles = new Set<string>();
const keptHunks = new Set<string>();

function hunkKey(scope: string, file: string, hunk: QaapGitHunk): string {
    return `${scope}\u0000${file}\u0000${gitHunkChangeLines(hunk).join('\n')}`;
}

/** HTTP services against the git review endpoint of the repository at `root`. */
export function createMobileDiffHunkReviewHttpServices(root: string, fetchImpl: typeof fetch = fetch): MobileDiffHunkReviewServices {
    return {
        loadFileDiff: async file => {
            const repoPath = toGitReviewRepoRelativePath(root, file);
            if (!repoPath) {
                // An absolute path outside this repository: there is nothing of this turn to review here.
                throw new MobileDiffHunkLoadError(404, true);
            }
            const query = new URLSearchParams({ root, file: repoPath });
            const response = await fetchImpl(`${QAAP_GIT_REVIEW_API_PATH}/diff?${query.toString()}`, { credentials: 'include' });
            if (!response.ok) {
                throw new MobileDiffHunkLoadError(response.status);
            }
            return await response.json() as QaapGitFileDiffResponse;
        },
        rejectHunk: async (file, hunk) => {
            const response = await fetchImpl(`${QAAP_GIT_REVIEW_API_PATH}/discard-hunk`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({
                    root,
                    file: toGitReviewRepoRelativePath(root, file) ?? file,
                    hunkChanges: gitHunkChangeLines(hunk),
                    hunkLines: gitHunkPatchLines(hunk),
                }),
            });
            if (!response.ok) {
                const body = await response.json().catch(() => undefined) as { error?: string } | undefined;
                throw new Error(body?.error ?? `discard failed (${response.status})`);
            }
        },
    };
}

/**
 * Adds an expand chevron to a file row of the diff summary and, when open, the file's hunks with Keep / Reject under
 * the row. `scope` (the repository root) keys the remembered state; `file` is the path the agent reported (absolute or
 * repo-relative) and `label` the shorter path shown to the user (defaults to `file`).
 */
export function attachMobileDiffHunkReview(
    row: HTMLElement,
    file: string,
    scope: string,
    services: MobileDiffHunkReviewServices,
    label: string = file,
): MobileDiffHunkReviewController {
    const fileKey = `${scope}\u0000${file}`;
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'theia-mobile-diff-summary-hunk-toggle codicon codicon-chevron-right';
    toggle.title = nls.localize('qaap/mobileProjects/transcriptReviewHunks', 'Review changes in {0}', label);
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', 'false');
    row.prepend(toggle);

    const panel = document.createElement('div');
    panel.className = 'theia-mobile-diff-summary-hunks';
    panel.hidden = true;

    const render = async (): Promise<void> => {
        panel.replaceChildren(statusLine(nls.localize('qaap/mobileProjects/transcriptHunksLoading', 'Loading changes…')));
        let diff: QaapGitFileDiffResponse;
        try {
            diff = await services.loadFileDiff(file);
        } catch (error) {
            if (isWorkspaceGone(error)) {
                panel.replaceChildren(statusLine(
                    nls.localize('qaap/mobileProjects/transcriptHunksWorkspaceGone', 'The workspace of this turn is no longer available.')));
                return;
            }
            // Anything else (git could not run in a busy tenant: 503, a 400, a network error) may pass: offer a retry.
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'theia-mobile-diff-summary-hunk-action theia-mod-retry';
            retry.textContent = nls.localize('qaap/mobileProjects/transcriptHunksRetry', 'Retry');
            retry.addEventListener('click', event => {
                event.stopPropagation();
                void render();
            });
            const failed = statusLine(nls.localize('qaap/mobileProjects/transcriptHunksFailed', 'Could not load the changes of this file.'));
            failed.append(' ', retry);
            panel.replaceChildren(failed);
            return;
        }
        if (diff.kind !== 'text' || diff.hunks.length === 0) {
            panel.replaceChildren(statusLine(diff.kind === 'binary'
                ? nls.localize('qaap/mobileProjects/transcriptHunksBinary', 'Binary file: review it in Changes.')
                : nls.localize('qaap/mobileProjects/transcriptHunksNone', 'No pending changes in this file.')));
            return;
        }
        panel.replaceChildren(...diff.hunks.map(hunk => renderHunk(hunk)));
    };

    const renderHunk = (hunk: QaapGitHunk): HTMLElement => {
        const key = hunkKey(scope, file, hunk);
        const block = document.createElement('div');
        block.className = 'theia-mobile-diff-summary-hunk';
        block.classList.toggle('theia-mod-kept', keptHunks.has(key));
        const head = document.createElement('div');
        head.className = 'theia-mobile-diff-summary-hunk-head';
        const header = document.createElement('span');
        header.className = 'theia-mobile-diff-summary-hunk-header';
        header.textContent = hunk.header.replace(/^(@@[^@]*@@).*$/, '$1');
        const keep = document.createElement('button');
        keep.type = 'button';
        keep.className = 'theia-mobile-diff-summary-hunk-action theia-mod-keep';
        keep.textContent = keptHunks.has(key)
            ? nls.localize('qaap/mobileProjects/transcriptHunkKept', 'Kept')
            : nls.localize('qaap/mobileProjects/transcriptHunkKeep', 'Keep');
        const reject = document.createElement('button');
        reject.type = 'button';
        reject.className = 'theia-mobile-diff-summary-hunk-action theia-mod-reject';
        reject.textContent = nls.localize('qaap/mobileProjects/transcriptHunkReject', 'Reject');
        head.append(header, keep, reject);

        const code = document.createElement('pre');
        code.className = 'theia-mobile-diff-summary-hunk-lines';
        const shown = hunk.lines.slice(0, HUNK_PREVIEW_MAX_LINES);
        for (const line of shown) {
            const lineEl = document.createElement('span');
            lineEl.className = `theia-mobile-diff-summary-hunk-line theia-mod-${line.type}`;
            lineEl.textContent = `${line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '} ${line.text}\n`;
            code.append(lineEl);
        }
        if (hunk.lines.length > shown.length) {
            const more = document.createElement('span');
            more.className = 'theia-mobile-diff-summary-hunk-line theia-mod-more';
            more.textContent = nls.localize('qaap/mobileProjects/transcriptHunkMoreLines', '… {0} more lines', String(hunk.lines.length - shown.length));
            code.append(more);
        }
        block.append(head, code);

        keep.addEventListener('click', event => {
            event.stopPropagation();
            keptHunks.add(key);
            block.classList.add('theia-mod-kept');
            keep.textContent = nls.localize('qaap/mobileProjects/transcriptHunkKept', 'Kept');
        });
        reject.addEventListener('click', event => {
            event.stopPropagation();
            keep.disabled = true;
            reject.disabled = true;
            void services.rejectHunk(file, hunk).then(
                () => { keptHunks.delete(key); return render(); },
                (error: unknown) => {
                    keep.disabled = false;
                    reject.disabled = false;
                    block.append(statusLine(error instanceof Error ? error.message : String(error), 'theia-mod-error'));
                },
            );
        });
        return block;
    };

    const setOpen = (open: boolean): void => {
        panel.hidden = !open;
        toggle.classList.toggle('codicon-chevron-right', !open);
        toggle.classList.toggle('codicon-chevron-down', open);
        toggle.setAttribute('aria-expanded', String(open));
        if (open) {
            expandedFiles.add(fileKey);
            void render();
        } else {
            expandedFiles.delete(fileKey);
        }
    };
    toggle.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        setOpen(!!panel.hidden);
    });
    toggle.addEventListener('keydown', event => event.stopPropagation());
    row.after(panel);
    if (expandedFiles.has(fileKey)) {
        setOpen(true);
    }
    return { toggle: () => setOpen(!!panel.hidden), isOpen: () => !panel.hidden };
}

/** Lets the row that hosts the review expand or collapse it (the whole row is the hit target). */
export interface MobileDiffHunkReviewController {
    readonly toggle: () => void;
    readonly isOpen: () => boolean;
}

/**
 * Only the server saying the turn's workspace is gone (410: a removed task worktree) or a file outside the turn's
 * repository (the local 404) means there is nothing to review. A 400 or 503 is no such proof: under pid exhaustion git
 * fails to start and used to read as "workspace gone" for a perfectly fine repository.
 */
function isWorkspaceGone(error: unknown): boolean {
    return error instanceof MobileDiffHunkLoadError && (error.status === 410 || (error.status === 404 && error.local));
}

function statusLine(text: string, modifier?: string): HTMLElement {
    const line = document.createElement('div');
    line.className = `theia-mobile-diff-summary-hunks-status${modifier ? ` ${modifier}` : ''}`;
    line.textContent = text;
    return line;
}

/** Tests only. */
export function resetMobileDiffHunkReviewStateForTests(): void {
    expandedFiles.clear();
    keptHunks.clear();
}
