// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only With Classpath-exception-2.0
// *****************************************************************************

// Pure helpers extracted from MobileProjectsTranscriptStickyComposerUi.
// These functions operate only on their parameters and do not access instance state.

import { nls } from '@theia/core/lib/common/nls';
import type { QaapGitChangedFile, QaapGitCommitWorkflowAction } from '@theia/qaap-shared-core/lib/common/qaap-git-review';

import { isTranscriptDocumentVisible } from '@theia/qaap-transcript/lib/common/qaap-transcript-document-visibility';
import type { StickyComposerChangedFileView } from '@theia/qaap-transcript/lib/browser/qaap-transcript-host-contracts';

// ─── Draft merge ─────────────────────────────────────────────────────────────

export function mergeFailedComposerDraft(failedDraft: string, currentDraft: string): string {
    const failed = failedDraft.trim();
    const current = currentDraft.trim();
    if (!failed) {
        return currentDraft;
    }
    if (!current || current === failed) {
        return failedDraft;
    }
    return `${failedDraft}\n\n${currentDraft}`;
}

/**
 * Puts a draft that a send gave back (a cancelled dirty-workspace dialog, a refused create) into the composer's
 * visible input and focuses it. The draft state is already restored by then, but the input the user typed in was
 * emptied on send and is not always rebuilt (its host was replaced while the dialog was open, or the composer has
 * no live target to remount for), which looked like the message was discarded. An input that already shows text
 * is left alone. The `input` event runs the composer's own draft bookkeeping and Send button state.
 * Returns true when the input shows the draft afterwards.
 */
export function showRestoredComposerDraft(host: ParentNode | undefined, draft: string): boolean {
    const input = host?.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
    if (!input || !input.isConnected || input.disabled || !draft.trim()) {
        return false;
    }
    if (!input.value.trim()) {
        input.value = draft;
        input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).Event('input', { bubbles: true }));
    }
    if (input.ownerDocument.activeElement !== input) {
        input.focus({ preventScroll: true });
    }
    try {
        input.setSelectionRange(input.value.length, input.value.length);
    } catch {
        /* selection unsupported on this element */
    }
    return input.value.trim() === draft.trim();
}

/**
 * Puts a ready prompt into the composer's visible input without sending it ("Ask the agent to remove them"): after any
 * text already typed (a blank line between), caret at the end, focused. The `input` event runs the composer's own draft
 * bookkeeping and Send button state. Returns false when there is no enabled input under `host`.
 */
export function prefillStickyComposerInput(host: ParentNode | undefined, text: string): boolean {
    const input = host?.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
    if (!input || !input.isConnected || input.disabled || !text.trim()) {
        return false;
    }
    const current = input.value.trimEnd();
    if (!current.includes(text.trim())) {
        input.value = current ? `${current}\n\n${text}` : text;
        input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).Event('input', { bubbles: true }));
    }
    input.focus({ preventScroll: true });
    try {
        input.setSelectionRange(input.value.length, input.value.length);
    } catch {
        /* selection unsupported on this element */
    }
    return true;
}

// ─── Focus steal check ───────────────────────────────────────────────────────

/**
 * True when `active` is a focus holder the idle composer may take focus from:
 * nothing/body, the composer textarea itself, the composer loading
 * placeholder, or xterm's hidden helper textarea (which grabs focus during
 * terminal boot but is never a user-facing input).
 */
export function isIdleComposerFocusStealable(active: Element | null, textarea: HTMLTextAreaElement | undefined): boolean {
    if (!active || active === document.body || (textarea !== undefined && active === textarea)) {
        return true;
    }
    return active instanceof HTMLElement
        && (active.classList.contains('theia-mod-loading') || active.classList.contains('xterm-helper-textarea'));
}

// ─── Agent activity check ────────────────────────────────────────────────────

export function hasComposerAgentActivity(activityFiles: {
    readonly files: readonly StickyComposerChangedFileView[];
    readonly stats?: { readonly added: number; readonly removed: number };
}): boolean {
    return activityFiles.files.length > 0
        || (activityFiles.stats?.added ?? 0) > 0
        || (activityFiles.stats?.removed ?? 0) > 0;
}

// ─── Changed files stats ─────────────────────────────────────────────────────

export function resolveChangedFilesStats(
    files: readonly StickyComposerChangedFileView[],
    fallback?: { readonly added: number; readonly removed: number },
): { readonly added: number; readonly removed: number } | undefined {
    if (files.length === 0) {
        return fallback;
    }
    let added = 0;
    let removed = 0;
    for (const file of files) {
        added += file.added ?? 0;
        removed += file.removed ?? 0;
    }
    if (added > 0 || removed > 0) {
        return { added, removed };
    }
    return fallback;
}

// ─── Git changed file mapping ────────────────────────────────────────────────

export function mapGitChangedFileToComposerView(file: QaapGitChangedFile): StickyComposerChangedFileView {
    const untracked = file.status === 'U' || file.status === '?';
    const created = untracked || file.status === 'A';
    return {
        path: file.path,
        kind: created ? 'created' : 'edited',
        added: file.adds > 0 ? file.adds : undefined,
        removed: file.dels > 0 ? file.dels : undefined,
        staged: file.staged,
    };
}

// ─── Git commit workflow label ───────────────────────────────────────────────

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

// ─── Background work guard ───────────────────────────────────────────────────

export function isComposerBackgroundWorkAllowed(): boolean {
    return isTranscriptDocumentVisible();
}
