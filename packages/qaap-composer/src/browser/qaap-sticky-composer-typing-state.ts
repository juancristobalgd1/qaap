// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Keeps the user's typing alive across a composer remount.
 *
 * The task / idle composer is rebuilt from scratch (`host.replaceChildren()`) by background remounts
 * (summary updates, agent catalog, send / queue outcomes...). The draft text survives because every
 * `input` event mirrors it into the host's draft field, but the focus and the caret did not: the new
 * textarea was never focused, so every key typed after the remount went to `<body>` and was dropped.
 * Seen live as characters lost after a pause in typing, or typing that stops after a couple of seconds.
 *
 * Callers stash the state right before they empty a composer host and restore it once the new composer
 * is in the DOM. A stash only exists while the composer textarea had the focus: a remount never pulls
 * the focus from somewhere else.
 */

const COMPOSER_INPUT_SELECTOR = '.theia-mobile-projects-sticky-composer-input';

export interface StickyComposerTypingState {
    readonly value: string;
    readonly selectionStart: number | null;
    readonly selectionEnd: number | null;
    readonly selectionDirection: 'forward' | 'backward' | 'none' | null;
}

const stashedTypingStateByHost = new WeakMap<HTMLElement, StickyComposerTypingState>();

/** The composer textarea inside `host` that has the focus, if any. */
function focusedComposerInput(host: HTMLElement): HTMLTextAreaElement | undefined {
    const active = host.ownerDocument.activeElement;
    return active instanceof host.ownerDocument.defaultView!.HTMLTextAreaElement
        && active.matches(COMPOSER_INPUT_SELECTOR)
        && host.contains(active)
        ? active
        : undefined;
}

/**
 * Records the focused composer textarea of `host` (value + caret) before the host is emptied. Calling it
 * again while the textarea is still focused refreshes the stash; calling it when nothing is focused keeps
 * an earlier stash, so a mount that empties the host in two steps keeps the first capture.
 */
export function stashStickyComposerTypingState(host: HTMLElement | undefined): void {
    if (!host) {
        return;
    }
    const input = focusedComposerInput(host);
    if (!input) {
        return;
    }
    stashedTypingStateByHost.set(host, {
        value: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
        selectionDirection: input.selectionDirection as StickyComposerTypingState['selectionDirection'],
    });
}

/** Drops a stash without restoring it (the composer was unmounted for good). */
export function discardStickyComposerTypingState(host: HTMLElement | undefined): void {
    if (host) {
        stashedTypingStateByHost.delete(host);
    }
}

/**
 * Puts the focus and the caret back in the rebuilt composer of `host`. The text itself is not touched: the
 * new textarea is built from the draft, which every keystroke already updated, and a remount that changes
 * the draft on purpose (send cleared it, a failed send restored it) must keep that value. When the text
 * changed, the caret is clamped to it. Returns true when a stash was restored.
 */
export function restoreStickyComposerTypingState(host: HTMLElement | undefined): boolean {
    if (!host) {
        return false;
    }
    const state = stashedTypingStateByHost.get(host);
    if (!state) {
        return false;
    }
    const input = host.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT_SELECTOR);
    if (!input || !input.isConnected || input.disabled) {
        // Keep the stash: a later mount of the same host may still restore it.
        return false;
    }
    stashedTypingStateByHost.delete(host);
    // Never steal focus back from an open Connect / sign-in modal while an async composer remount finishes.
    if (host.ownerDocument.querySelector('.theia-mobile-agent-login-dialog')) {
        return false;
    }
    if (host.ownerDocument.activeElement !== input) {
        input.focus({ preventScroll: true });
    }
    const length = input.value.length;
    const sameText = input.value === state.value;
    const start = sameText ? Math.min(state.selectionStart ?? length, length) : length;
    const end = sameText ? Math.min(state.selectionEnd ?? start, length) : length;
    try {
        input.setSelectionRange(start, end, state.selectionDirection ?? undefined);
    } catch {
        /* selection unsupported on this element */
    }
    return true;
}
