// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapPromptSuggestion } from '@theia/qaap-shared-core/lib/common/qaap-prompt-suggestion';
import { isStickyComposerMentionPopoverOpen } from '../common/qaap-sticky-composer-prompt-history-core';

/** The suggestion offered for a conversation, keyed by the turn (task) that produced it. */
export interface QaapComposerPromptSuggestionSource {
    readonly conversationId: string;
    readonly suggestion: QaapPromptSuggestion;
}

/**
 * Suggestions dismissed with Escape (or replaced by a send), shared by every composer mounted for the same
 * conversation and kept across re-renders: the composer is rebuilt often, a dismissal must not come back.
 */
const dismissedSuggestionKeys = new Set<string>();

function dismissKey(source: QaapComposerPromptSuggestionSource): string {
    return `${source.conversationId}\u0000${source.suggestion.taskId}`;
}

/** Test hook: forget every dismissal. */
export function resetQaapComposerPromptSuggestionDismissals(): void {
    dismissedSuggestionKeys.clear();
}

export interface QaapComposerPromptSuggestionOptions {
    readonly input: HTMLTextAreaElement;
    /** Where the hint chip goes (next to the textarea). */
    readonly hintHost: HTMLElement;
    /** The open conversation's current suggestion (already filtered: latest turn, nothing running). */
    readonly getSource: () => QaapComposerPromptSuggestionSource | undefined;
    /** False while a turn runs or the composer cannot send. */
    readonly isAvailable: () => boolean;
    /** Puts the accepted text in the draft the way typing would (draft state, highlight, send button). */
    readonly insert: (text: string) => void;
}

export interface QaapComposerPromptSuggestionController {
    /** Re-reads the suggestion and the draft; call after the summary, the draft or the working state changed. */
    sync(): void;
    /** Tab / ArrowRight accept and Escape dismisses while the ghost text shows; `true` when the key was used. */
    handleKeydown(ev: KeyboardEvent): boolean;
    /** The user sent a message: the suggestion of the previous turn will not come back. */
    noteSubmit(): void;
    /** The text currently shown as ghost text, if any. */
    readonly visibleText: string | undefined;
}

/**
 * Ghost text in the EMPTY composer: the harness's predicted next prompt (Claude Code today) replaces the
 * placeholder, with a small hint chip. Tab, or ArrowRight on the empty draft, inserts it; Escape dismisses it for
 * that turn; typing hides it (it is the placeholder); on touch the chip itself inserts it.
 */
export function attachQaapComposerPromptSuggestion(options: QaapComposerPromptSuggestionOptions): QaapComposerPromptSuggestionController {
    const { input } = options;
    let savedPlaceholder: string | undefined;
    let appliedPlaceholder: string | undefined;
    let shown: QaapComposerPromptSuggestionSource | undefined;

    const hint = input.ownerDocument.createElement('button');
    hint.type = 'button';
    hint.className = 'qaap-composer-prompt-suggestion-hint';
    hint.hidden = true;
    const hintKey = input.ownerDocument.createElement('span');
    hintKey.className = 'qaap-composer-prompt-suggestion-hint-key';
    hintKey.setAttribute('aria-hidden', 'true');
    hintKey.textContent = '⇥';
    const hintLabel = input.ownerDocument.createElement('span');
    hintLabel.className = 'qaap-composer-prompt-suggestion-hint-label';
    hintLabel.textContent = nls.localizeByDefault('Tab');
    hint.append(hintKey, hintLabel);
    // A pointer press must not take focus from the textarea (and close the mobile keyboard) before the click lands.
    hint.addEventListener('mousedown', ev => ev.preventDefault());
    hint.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        accept();
    });
    options.hintHost.append(hint);

    const resolveVisible = (): QaapComposerPromptSuggestionSource | undefined => {
        if (input.value.length > 0 || input.disabled || !options.isAvailable()) {
            return undefined;
        }
        const source = options.getSource();
        return source && source.suggestion.text && !dismissedSuggestionKeys.has(dismissKey(source)) ? source : undefined;
    };

    const sync = (): void => {
        const next = resolveVisible();
        shown = next;
        const text = next?.suggestion.text;
        input.classList.toggle('theia-mod-prompt-suggestion', !!text);
        if (text) {
            if (appliedPlaceholder === undefined) {
                savedPlaceholder = input.placeholder;
            }
            if (input.placeholder !== text) {
                input.placeholder = text;
            }
            appliedPlaceholder = text;
        } else if (appliedPlaceholder !== undefined) {
            // Only restore when no other controller (e.g. a moved-to-cloud lock) already replaced our placeholder.
            if (input.placeholder === appliedPlaceholder && savedPlaceholder !== undefined) {
                input.placeholder = savedPlaceholder;
            }
            appliedPlaceholder = undefined;
            savedPlaceholder = undefined;
        }
        hint.hidden = !text;
        if (text) {
            const label = nls.localize('qaap/composer/promptSuggestionAccept', 'Use suggested prompt: {0}', text);
            hint.title = nls.localize('qaap/composer/promptSuggestionAcceptHint', 'Press Tab to use this prompt, Esc to dismiss');
            hint.setAttribute('aria-label', label);
        }
    };

    function accept(): void {
        const source = shown ?? resolveVisible();
        // A late accept must never prepend the suggestion to a draft the user already started.
        if (!source || input.value.length > 0) {
            sync();
            return;
        }
        const text = source.suggestion.text;
        options.insert(text);
        try {
            input.focus();
            input.setSelectionRange(text.length, text.length);
        } catch {
            // Detached or hidden textarea: the draft is set anyway.
        }
        sync();
    }

    const dismiss = (): void => {
        if (shown) {
            dismissedSuggestionKeys.add(dismissKey(shown));
        }
        sync();
    };

    input.addEventListener('input', sync);
    sync();

    return {
        sync,
        handleKeydown: ev => {
            if (!shown || ev.defaultPrevented || ev.isComposing || ev.keyCode === 229
                || ev.shiftKey || ev.altKey || ev.metaKey || ev.ctrlKey || input.value.length > 0
                || isStickyComposerMentionPopoverOpen(input)) {
                return false;
            }
            if (ev.key === 'Tab' || ev.key === 'ArrowRight') {
                ev.preventDefault();
                accept();
                return true;
            }
            if (ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopPropagation();
                dismiss();
                return true;
            }
            return false;
        },
        noteSubmit: () => {
            const source = options.getSource();
            if (source) {
                dismissedSuggestionKeys.add(dismissKey(source));
            }
            sync();
        },
        get visibleText(): string | undefined {
            return shown?.suggestion.text;
        },
    };
}
