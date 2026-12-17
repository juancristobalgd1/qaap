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
 * after the open cannot claim it. A mount of another conversation never takes or drops it.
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
    readonly caretToEnd?: boolean;
}

let pendingRequest: TaskOpenFocusRequest | undefined;

/** The request the last successful claim took, so a mount that could not use it can hand it back. */
let lastClaimedRequest: TaskOpenFocusRequest | undefined;

/** Files the request: the user just opened `conversationId`. Replaces an earlier request. */
export function requestTaskComposerFocusOnOpen(
    conversationId: string,
    now: number = Date.now(),
    options?: { readonly caretToEnd?: boolean },
): void {
    pendingRequest = {
        conversationId,
        requestedAt: now,
        ...(options?.caretToEnd ? { caretToEnd: true } : {}),
    };
    lastClaimedRequest = undefined;
}

/**
 * Takes the request for `conversationId` if one is pending and fresh. Returns true when the caller should try to
 * focus the composer.
 *
 * A request for ANOTHER conversation is left alone: switching from task A to task B mounts composers for A, for the
 * idle shell and for B in some order, and a mount that does not belong to the open must not destroy it. Only the
 * TTL retires an unclaimed request.
 */
export function consumeTaskComposerFocusRequest(conversationId: string, now: number = Date.now()): boolean {
    const request = pendingRequest;
    if (!request) {
        return false;
    }
    if (now - request.requestedAt > TASK_OPEN_FOCUS_REQUEST_TTL_MS) {
        pendingRequest = undefined;
        return false;
    }
    if (request.conversationId !== conversationId) {
        return false;
    }
    pendingRequest = undefined;
    lastClaimedRequest = request;
    return true;
}

/**
 * Hands back the request this conversation's mount claimed but could not use (the mount was superseded before it
 * finished, or its textarea was not ready yet), so the mount that follows can still focus. The original request
 * time is kept: the TTL does not restart. A newer request filed meanwhile wins.
 */
export function unclaimTaskComposerFocusRequest(conversationId: string): void {
    if (!pendingRequest && lastClaimedRequest?.conversationId === conversationId) {
        pendingRequest = lastClaimedRequest;
    }
}

/** Drops any pending request (tests, and a surface teardown that will not mount a composer). */
export function clearTaskComposerFocusRequest(): void {
    pendingRequest = undefined;
    lastClaimedRequest = undefined;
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
    /** The conversation whose request the caller claimed: handed back when the composer is not ready yet. */
    conversationId?: string,
): boolean {
    if (isNarrowViewport()) {
        return false;
    }
    const doc = host.ownerDocument;
    const input = host.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT_SELECTOR);
    if (!input || !input.isConnected || input.disabled || input.classList.contains('theia-mod-loading')) {
        // Not ready yet (placeholder, still loading): the real composer mounts next and may still claim the open.
        if (conversationId !== undefined) {
            unclaimTaskComposerFocusRequest(conversationId);
        }
        return false;
    }
    const active = doc.activeElement;
    if (active === input) {
        if (lastClaimedRequest?.caretToEnd && input.value.length > 0) {
            input.setSelectionRange(input.value.length, input.value.length);
            return true;
        }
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
    if (doc.activeElement === input && input.value.length > 0) {
        input.setSelectionRange(input.value.length, input.value.length);
    }
    return doc.activeElement === input;
}
