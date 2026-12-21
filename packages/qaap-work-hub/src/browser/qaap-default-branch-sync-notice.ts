// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Floating "Keep <default branch> up to date?" card. It offers to fast-forward the local default branch
 * so AI diffs (which compare against it) stay accurate. A non-modal dialog: it never takes focus away from
 * the composer when it appears, Escape while focus is inside it means "Not now", and the card is built
 * with DOM nodes only (the count is a `<strong>`; no localized text goes through `innerHTML`).
 */

import { nls } from '@theia/core/lib/common/nls';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';

export interface QaapDefaultBranchSyncNoticeHandlers {
    /** "Keep it up to date". */
    readonly onAccept: () => void;
    /** "Not now", the round close button or Escape. */
    readonly onDismiss: () => void;
}

export interface QaapDefaultBranchSyncNoticeInfo {
    /** Short branch name, e.g. `master`. */
    readonly branch: string;
    /** Commits the local branch is behind; at least 1. */
    readonly behind: number;
}

export interface QaapDefaultBranchSyncNoticeController {
    readonly root: HTMLElement;
    /** While busy the buttons are disabled (the sync is running). */
    setBusy(busy: boolean): void;
    dispose(): void;
}

/** Markers substituted into the localized body so it can be split around the bold count without `innerHTML`. */
const BRANCH_MARKER = '\u0001branch\u0001';
const COUNT_MARKER = '\u0001count\u0001';

let noticeSequence = 0;

/** "332 commits behind" / "1 commit behind". */
export function formatQaapDefaultBranchBehind(behind: number): string {
    return behind === 1
        ? nls.localize('theia/qaap-work-hub/defaultBranchSync/behindOne', '{0} commit behind', behind)
        : nls.localize('theia/qaap-work-hub/defaultBranchSync/behindMany', '{0} commits behind', behind);
}

/** Splits the localized body into text, the branch (code) and the count (strong) without ever parsing markup. */
function buildBody(target: HTMLElement, info: QaapDefaultBranchSyncNoticeInfo): void {
    const template = nls.localize(
        'theia/qaap-work-hub/defaultBranchSync/body',
        'Local {0} is {1}. Qaaq can sync it so AI diffs stay accurate.',
        BRANCH_MARKER,
        COUNT_MARKER,
    );
    const pattern = new RegExp(`(${BRANCH_MARKER}|${COUNT_MARKER})`);
    for (const part of template.split(pattern)) {
        if (part === BRANCH_MARKER) {
            const branch = target.ownerDocument.createElement('span');
            branch.className = 'qaap-default-branch-sync-notice-branch';
            branch.textContent = info.branch;
            target.append(branch);
        } else if (part === COUNT_MARKER) {
            const count = target.ownerDocument.createElement('strong');
            count.className = 'qaap-default-branch-sync-notice-count';
            count.textContent = formatQaapDefaultBranchBehind(info.behind);
            target.append(count);
        } else if (part) {
            target.append(target.ownerDocument.createTextNode(part));
        }
    }
}

/** Mount (or replace) the notice on `document.body`. Focus is left where it is. */
export function showDefaultBranchSyncNotice(
    info: QaapDefaultBranchSyncNoticeInfo,
    handlers: QaapDefaultBranchSyncNoticeHandlers,
): QaapDefaultBranchSyncNoticeController {
    document.querySelectorAll('.qaap-default-branch-sync-notice').forEach(node => node.remove());
    const id = `qaap-default-branch-sync-notice-${++noticeSequence}`;

    const root = document.createElement('div');
    root.className = 'qaap-default-branch-sync-notice';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    root.setAttribute('aria-labelledby', `${id}-title`);
    root.setAttribute('aria-describedby', `${id}-body`);

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'qaap-default-branch-sync-notice-close';
    close.title = nls.localize('theia/qaap-work-hub/defaultBranchSync/close', 'Dismiss');
    close.setAttribute('aria-label', close.title);
    const closeIcon = document.createElement('span');
    closeIcon.className = 'codicon codicon-close';
    closeIcon.setAttribute('aria-hidden', 'true');
    close.append(closeIcon);
    close.addEventListener('click', () => handlers.onDismiss());
    root.append(close);

    const title = document.createElement('div');
    title.id = `${id}-title`;
    title.className = 'qaap-default-branch-sync-notice-title';
    title.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/title', 'Keep {0} up to date?', info.branch);
    root.append(title);

    const body = document.createElement('div');
    body.id = `${id}-body`;
    body.className = 'qaap-default-branch-sync-notice-body';
    buildBody(body, info);
    root.append(body);

    const actions = document.createElement('div');
    actions.className = 'qaap-default-branch-sync-notice-actions';
    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'qaap-default-branch-sync-notice-action qaap-mod-later';
    later.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/notNow', 'Not now');
    later.addEventListener('click', () => handlers.onDismiss());
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.className = 'qaap-default-branch-sync-notice-action qaap-mod-primary';
    accept.textContent = nls.localize('theia/qaap-work-hub/defaultBranchSync/accept', 'Keep it up to date');
    accept.addEventListener('click', () => handlers.onAccept());
    actions.append(later, accept);
    root.append(actions);

    // Escape only counts while focus is inside the card, so it never swallows the composer's own Escape.
    root.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            handlers.onDismiss();
        }
    });

    document.body.append(root);

    // The card shares the overlay slot of the agent-CLI update toast (top-right on desktop, above the composer on
    // phones). Track both so it stacks under that toast instead of covering it and never sits over the composer.
    const view = root.ownerDocument.defaultView ?? window;
    const cliToastSelector = '.qaap-agent-cli-update-toast';
    const updatePosition = (): void => {
        const composer = MobileSnackbar.findVisibleStickyComposer();
        const composerTop = composer?.getBoundingClientRect().top;
        const lift = composerTop === undefined ? 0 : Math.max(0, view.innerHeight - composerTop + 12);
        root.style.setProperty('--qaap-default-branch-sync-notice-composer-lift', `${Math.round(lift)}px`);
        const cliToast = root.ownerDocument.querySelector(cliToastSelector);
        const cliRect = cliToast?.getBoundingClientRect();
        // Only a toast anchored in the top half shares our slot (it moves to the bottom in a maximized panel).
        const stack = cliRect && cliRect.height > 0 && cliRect.top < view.innerHeight / 2
            ? Math.round(cliRect.bottom + 12)
            : 0;
        root.style.setProperty('--qaap-default-branch-sync-notice-stack-top', stack ? `${stack}px` : '');
    };
    updatePosition();
    view.addEventListener('resize', updatePosition, { passive: true });
    const composerEl = MobileSnackbar.findVisibleStickyComposer();
    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(updatePosition);
    if (composerEl) {
        resizeObserver?.observe(composerEl);
    }
    let observedToast: Element | undefined;
    const observeToast = (): void => {
        const toast = root.ownerDocument.querySelector(cliToastSelector) ?? undefined;
        if (toast !== observedToast) {
            if (observedToast) {
                resizeObserver?.unobserve(observedToast);
            }
            observedToast = toast;
            if (toast) {
                resizeObserver?.observe(toast);
            }
        }
        updatePosition();
    };
    // Direct children of body only: the toast mounts and unmounts there.
    const bodyObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(observeToast);
    bodyObserver?.observe(document.body, { childList: true });
    observeToast();

    return {
        root,
        setBusy(busy: boolean): void {
            root.classList.toggle('qaap-mod-busy', busy);
            root.setAttribute('aria-busy', String(busy));
            later.disabled = busy;
            accept.disabled = busy;
        },
        dispose(): void {
            bodyObserver?.disconnect();
            resizeObserver?.disconnect();
            view.removeEventListener('resize', updatePosition);
            root.remove();
        },
    };
}
