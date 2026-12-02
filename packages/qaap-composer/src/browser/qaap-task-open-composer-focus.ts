// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Focus for the task composer when the user opens a task on desktop.
 *
 * Opening a task from the sidebar list used to leave the focus on the sidebar row or on `<body>`, so the
 * user had to click the composer before typing. The composer cannot just focus itself on every mount:
 * it is rebuilt by background remounts (summary updates, agent catalog, send outcomes), and a remount
 * must never pull the focus from where the user is (see `qaap-sticky-composer-typing-state.ts`).
 *
 * So the open is split in two. The code path of an explicit open (`openConversationSummary`) files a request
 * for that conversation; the composer mount consumes it once and focuses the textarea if it is still safe.
 * A request that no mount consumes within {@link TASK_OPEN_FOCUS_REQUEST_TTL_MS} (the conversation may load from the network between the click and the mount) is dropped, so a remount long
 * after the open cannot claim it.
 */
export const TASK_OPEN_FOCUS_REQUEST_TTL_MS = 8000;

const COMPOSER_INPUT_SELECTOR = '.theia-mobile-projects-sticky-composer-input';

/** Fields the user may be typing into: the focus is never taken from them. */
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

/** Containers of a modal surface (dialog, Theia dialog shade): focus belongs to it while it is open. */
const DIALOG_SELECTOR = '[role="dialog"], [aria-modal="true"], dialog[open], .theia-dialog-shade';

/** Modals that are attached to the DOM only while open. */
const OPEN_MODAL_SELECTOR = 'dialog[open], .theia-dialog-shade';

interface TaskOpenFocusRequest {
    readonly conversationId: string;
    readonly requestedAt: number;
}

let pendingRequest: TaskOpenFocusRequest | undefined;

/** Files the request: the user just opened `conversationId`. Replaces an earlier request. */
export function requestTaskComposerFocusOnOpen(conversationId: string, now: number = Date.now()): void {
    pendingRequest = { conversationId, requestedAt: now };
}

/**
 * Takes the request for `conversationId` if one is pending and fresh. A request for another conversation, or
 * one that outlived its TTL, is dropped. Returns true when the caller should try to focus the composer.
 */
export function consumeTaskComposerFocusRequest(conversationId: string, now: number = Date.now()): boolean {
    const request = pendingRequest;
    if (!request) {
        return false;
    }
    if (request.conversationId !== conversationId || now - request.requestedAt > TASK_OPEN_FOCUS_REQUEST_TTL_MS) {
        // A stale or foreign request is dead either way: a later mount must not inherit it.
        pendingRequest = undefined;
        return false;
    }
    pendingRequest = undefined;
    return true;
}

/** Drops any pending request (tests, and a surface teardown that will not mount a composer). */
export function clearTaskComposerFocusRequest(): void {
    pendingRequest = undefined;
}

/** Whether `element` is a field the user may be typing into (the composer's own textarea is not "another" field). */
function isOtherEditableField(element: Element, input: HTMLTextAreaElement): boolean {
    return element !== input && element.matches(EDITABLE_SELECTOR);
}

/**
 * The Work Hub sessions sidebar. It is `role="dialog" aria-modal="true"` for the narrow overlay, but on desktop it
 * is a persistent panel next to the task: opening a task from its list must move the focus to the composer even
 * though the panel stays visible. (This helper never runs on a narrow viewport, where the overlay does block.)
 */
const PERSISTENT_PANEL_SELECTOR = '.theia-mobile-work-hub-sessions-sidebar';

/** Whether the focus sits in a blocking dialog that does not contain the composer (the task sheet itself is a dialog on mobile). */
function isInForeignDialog(element: Element, input: HTMLTextAreaElement): boolean {
    const dialog = element.closest(DIALOG_SELECTOR);
    return !!dialog && !dialog.contains(input) && !dialog.matches(PERSISTENT_PANEL_SELECTOR);
}

/**
 * Focuses the task composer textarea inside `host` after the user opened its task.
 *
 * Desktop only: on a narrow viewport the focus would open the soft keyboard over the transcript the user came
 * to read. Nothing is taken from another editable field or from a dialog. Returns true when the focus moved.
 */
export function focusTaskComposerOnOpen(
    host: HTMLElement,
    /** `matchesMobileNarrowViewport` from core in production; injected so this module stays free of the core shell. */
    isNarrowViewport: () => boolean,
): boolean {
    if (isNarrowViewport()) {
        return false;
    }
    const doc = host.ownerDocument;
    const input = host.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT_SELECTOR);
    if (!input || !input.isConnected || input.disabled || input.classList.contains('theia-mod-loading')) {
        return false;
    }
    const active = doc.activeElement;
    if (active === input) {
        return false;
    }
    if (active && active !== doc.body && (isOtherEditableField(active, input) || isInForeignDialog(active, input))) {
        return false;
    }
    // A modal that is open while focus is still on `<body>`. Only dialogs that exist while open count here: a
    // `[role="dialog"]` sheet can stay in the DOM hidden, which must not block the focus.
    const openDialog = doc.querySelector(OPEN_MODAL_SELECTOR);
    if (openDialog && !openDialog.contains(input)) {
        return false;
    }
    input.focus({ preventScroll: true });
    return doc.activeElement === input;
}
