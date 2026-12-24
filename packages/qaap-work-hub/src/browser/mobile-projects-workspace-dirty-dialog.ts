// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AbstractDialog, DialogProps } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';
import { beginTurnUserDecisionWait } from '@theia/qaap-shared-core/lib/common/qaap-turn-user-decision-wait';
import { QaapDirtyWorkspaceError, type QaapAgentConversationIsolation } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

/** What the user chose for a task that would share a dirty working tree. */
export type QaapDirtyWorkspaceChoice = 'startClean' | 'continueHere';

/** How many changed paths the dialog lists by name; the count always covers all of them. */
const LISTED_PATH_LIMIT = 5;

/**
 * Asks before a new task shares a working tree with uncommitted changes. Resolves to the chosen
 * action, or `undefined` when the user cancels (the close button or Escape), which cancels the submit.
 */
export class QaapDirtyWorkspaceDialog extends AbstractDialog<QaapDirtyWorkspaceChoice | undefined> {
    /**
     * Enter accepts the dialog and returns this choice. Start clean is the default, so Enter starts a clean
     * worktree; Escape and the Cancel button close the dialog, which resolves `undefined`.
     */
    protected choice: QaapDirtyWorkspaceChoice | undefined = 'startClean';

    constructor(files: readonly string[], total: number, branchChoice = false) {
        super({
            title: branchChoice ? nls.localize('qaap/chatBranch/title', 'Choose where to start this chat')
                : nls.localize('qaap/workspaceDirty/title', 'This workspace has uncommitted changes'),
        } as DialogProps);
        const message = document.createElement('div');
        message.textContent = branchChoice ? nls.localize('qaap/chatBranch/message',
            'Qaap could not safely switch branches. Continue on the current branch or start in an isolated folder from the default branch?') : total === 0
            ? nls.localize('qaap/workspaceDirty/editor', 'The editor has unsaved changes. Start in a clean worktree or continue here.')
            : total === 1 ? nls.localize('qaap/workspaceDirty/oneFile',
                'A file was changed outside this task. Start in a clean worktree to keep it out of this task\'s changes, or continue here.')
            : nls.localize(
            'qaap/workspaceDirty/body',
            '{0} files were changed outside this task. Start in a clean worktree to keep them out of this task\'s changes, or continue here.',
            total,
        );
        this.contentNode.appendChild(message);
        if (files.length > 0) {
            const list = document.createElement('ul');
            for (const file of files.slice(0, LISTED_PATH_LIMIT)) {
                const item = document.createElement('li');
                item.textContent = file;
                list.appendChild(item);
            }
            this.contentNode.appendChild(list);
        }
        this.appendCloseButton(nls.localizeByDefault('Cancel'));
        this.appendChoiceButton(branchChoice ? nls.localize('qaap/chatBranch/current', 'Keep current branch')
            : nls.localize('qaap/workspaceDirty/continueHere', 'Continue here'), false, 'continueHere');
        this.acceptButton = this.appendChoiceButton(branchChoice ? nls.localize('qaap/chatBranch/isolated', 'Start in isolated folder')
            : nls.localize('qaap/workspaceDirty/startClean', 'Start clean'), true, 'startClean');
    }

    get value(): QaapDirtyWorkspaceChoice | undefined {
        return this.choice;
    }

    protected appendChoiceButton(label: string, primary: boolean, choice: QaapDirtyWorkspaceChoice): HTMLButtonElement {
        const button = this.appendButton(label, primary);
        button.addEventListener('click', () => {
            this.choice = choice;
            this.accept();
        });
        return button;
    }
}

/** Shows the dirty-workspace dialog and resolves the user's choice, or `undefined` when cancelled. */
export function openQaapDirtyWorkspaceDialog(files: readonly string[], total: number, branchChoice = false): Promise<QaapDirtyWorkspaceChoice | undefined> {
    return new QaapDirtyWorkspaceDialog(files, total, branchChoice).open();
}

/** The create options a dirty-workspace choice retries with. */
export type QaapDirtyWorkspaceRetryOptions = { readonly isolation?: QaapAgentConversationIsolation; readonly acceptDirty?: boolean; readonly autoBranch?: 'isolated' };

const DIRTY_WORKSPACE_CHOICE_KEY_PREFIX = 'qaap.dirtyWorkspaceChoice:';

function dirtyWorkspaceStorageKey(cwd: string | undefined): string | undefined {
    const normalized = cwd?.trim().replace(/[\\/]+$/, '');
    return normalized ? `${DIRTY_WORKSPACE_CHOICE_KEY_PREFIX}${normalized}` : undefined;
}

/** Reads the dirty-workspace decision remembered for `cwd` in this browser tab (`sessionStorage`). */
export function readRememberedDirtyWorkspaceChoice(cwd: string | undefined): QaapDirtyWorkspaceChoice | undefined {
    const key = dirtyWorkspaceStorageKey(cwd);
    if (!key || typeof sessionStorage === 'undefined') {
        return undefined;
    }
    try {
        const value = sessionStorage.getItem(key);
        return value === 'startClean' || value === 'continueHere' ? value : undefined;
    } catch {
        return undefined;
    }
}

/** Remembers the user's dirty-workspace decision for `cwd` for the rest of this browser tab session. */
export function rememberDirtyWorkspaceChoice(cwd: string | undefined, choice: QaapDirtyWorkspaceChoice): void {
    const key = dirtyWorkspaceStorageKey(cwd);
    if (!key || typeof sessionStorage === 'undefined') {
        return;
    }
    try {
        sessionStorage.setItem(key, choice);
    } catch {
        // Storage disabled or full: fall back to prompting on the next create.
    }
}

/** Clears the remembered dirty-workspace choice for `cwd` (or all entries when omitted). */
export function clearRememberedDirtyWorkspaceChoice(cwd?: string): void {
    if (typeof sessionStorage === 'undefined') {
        return;
    }
    try {
        if (cwd !== undefined) {
            const key = dirtyWorkspaceStorageKey(cwd);
            if (key) {
                sessionStorage.removeItem(key);
            }
            return;
        }
        const toRemove: string[] = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const k = sessionStorage.key(i);
            if (k && k.startsWith(DIRTY_WORKSPACE_CHOICE_KEY_PREFIX)) {
                toRemove.push(k);
            }
        }
        for (const k of toRemove) {
            sessionStorage.removeItem(k);
        }
    } catch {
        // Ignore storage errors.
    }
}

/**
 * Handles a create refused with 409 `dirty_workspace`: reuses the remembered session choice for
 * `cwd` when present, otherwise asks the user once, remembers their choice for the session, and
 * retries. "Start clean" retries in a worktree; "Continue here" retries sharing the tree. Resolves
 * `undefined` when the user cancels, in which case nothing was created.
 */
export async function retryAfterDirtyWorkspace<T>(
    error: QaapDirtyWorkspaceError,
    retry: (options: QaapDirtyWorkspaceRetryOptions) => Promise<T>,
    ask: (files: readonly string[], total: number, branchChoice?: boolean) => Promise<QaapDirtyWorkspaceChoice | undefined> = openQaapDirtyWorkspaceDialog,
    cwd?: string,
): Promise<T | undefined> {
    // Branch safety depends on this checkout and this turn. Never reuse a previous answer.
    const remembered = error.branchChoice ? undefined : readRememberedDirtyWorkspaceChoice(cwd);
    let choice = remembered;
    if (!choice) {
        // The turn waits for the user, not for the agent: keep the no-progress watchdog quiet meanwhile.
        const endWait = beginTurnUserDecisionWait();
        try {
            choice = await ask(error.files, error.total, error.branchChoice);
        } finally {
            endWait();
        }
    }
    if (!choice) {
        return undefined;
    }
    if (error.branchChoice) {
        return retry(choice === 'startClean' ? { isolation: 'worktree', autoBranch: 'isolated' } : { isolation: 'none', acceptDirty: true });
    }
    let result: T | undefined;
    try {
        result = choice === 'startClean'
            ? await retry({ isolation: 'worktree' })
            : await retry({ acceptDirty: true });
    } catch (retryError) {
        if (remembered) {
            clearRememberedDirtyWorkspaceChoice(cwd);
        }
        throw retryError;
    }
    if (!remembered && cwd && result !== undefined) {
        rememberDirtyWorkspaceChoice(cwd, choice);
    }
    return result;
}
