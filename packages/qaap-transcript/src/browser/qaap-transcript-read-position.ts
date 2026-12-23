// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';

const STORAGE_PREFIX = 'qaap.transcript.readPosition.';
const MESSAGE_SELECTOR = '[data-transcript-message-id]';

interface StoredTranscriptReadPosition {
    readonly messageId: string;
    readonly offsetTop: number;
    readonly at: number;
}

function storageKey(conversationId: string): string {
    return `${STORAGE_PREFIX}${conversationId}`;
}

function readStoredPosition(conversationId: string): StoredTranscriptReadPosition | undefined {
    try {
        const raw = window.localStorage.getItem(storageKey(conversationId));
        if (!raw) {
            return undefined;
        }
        const parsed = JSON.parse(raw) as Partial<StoredTranscriptReadPosition>;
        if (typeof parsed.messageId !== 'string' || !parsed.messageId || typeof parsed.offsetTop !== 'number') {
            return undefined;
        }
        return {
            messageId: parsed.messageId,
            offsetTop: parsed.offsetTop,
            at: typeof parsed.at === 'number' ? parsed.at : 0,
        };
    } catch {
        return undefined;
    }
}

function writeStoredPosition(conversationId: string, position: StoredTranscriptReadPosition): void {
    try {
        window.localStorage.setItem(storageKey(conversationId), JSON.stringify(position));
    } catch {
        // localStorage may be disabled; the transcript still works without persistence.
    }
}

export function restoreTranscriptReadPosition(scroller: HTMLElement, conversationId: string): boolean {
    const stored = readStoredPosition(conversationId);
    if (!stored) {
        return false;
    }
    const row = [...scroller.querySelectorAll<HTMLElement>(MESSAGE_SELECTOR)]
        .find(candidate => candidate.getAttribute('data-transcript-message-id') === stored.messageId);
    if (!row) {
        return false;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    // Anchor the row's top `stored.offsetTop` px below the scroller's top. The delta form is
    // deliberate: `rowRect.top - scrollerRect.top` is the row's current position relative to the
    // viewport, which already carries the current scrollTop, so applying it with `+=` cancels that
    // term and lands at `absoluteRowOffset - stored.offsetTop` regardless of where the scroll was.
    // An absolute assignment (`scrollTop = rowRect.top - scrollerRect.top + …`) leaves the current
    // scrollTop uncancelled and restores to an essentially arbitrary position — see the spec's 136.
    scroller.scrollTop += rowRect.top - scrollerRect.top - stored.offsetTop;
    return true;
}

/** Where the reader left the conversation: the message and how far its top was from the top of the scroller. */
export function resolveStoredTranscriptReadPosition(
    conversationId: string,
    messages: readonly { readonly id?: string }[],
): { readonly index: number; readonly offsetTop: number } | undefined {
    const stored = readStoredPosition(conversationId);
    if (!stored) {
        return undefined;
    }
    const index = messages.findIndex(message => message.id === stored.messageId);
    return index >= 0 ? { index, offsetTop: stored.offsetTop } : undefined;
}

/** Live persistence per scroller, so a conversation switch can save it before swapping rows. */
const activeReadPositionFreezers = new WeakMap<HTMLElement, () => void>();

/**
 * Records the reader's position for the conversation currently mounted in `scroller`, then stops
 * that persistence from writing again. Call before the scroller's rows are replaced by another
 * conversation: from then on the rows no longer belong to the persisted conversation, and the
 * disposer (which runs after the swap) would otherwise store a row of the new conversation under
 * the old id, so switching back could never restore the position.
 */
export function freezeTranscriptReadPosition(scroller: HTMLElement): void {
    const freeze = activeReadPositionFreezers.get(scroller);
    activeReadPositionFreezers.delete(scroller);
    freeze?.();
}

export function attachTranscriptReadPositionPersistence(scroller: HTMLElement, conversationId: string): Disposable {
    let timer: number | undefined;
    let frozen = false;

    const persist = (): void => {
        timer = undefined;
        if (frozen) {
            return;
        }
        const scrollerRect = scroller.getBoundingClientRect();
        const row = [...scroller.querySelectorAll<HTMLElement>(MESSAGE_SELECTOR)]
            .find(candidate => candidate.getBoundingClientRect().bottom >= scrollerRect.top + 8);
        if (!row) {
            return;
        }
        const messageId = row.getAttribute('data-transcript-message-id');
        if (!messageId) {
            return;
        }
        writeStoredPosition(conversationId, {
            messageId,
            offsetTop: row.getBoundingClientRect().top - scrollerRect.top,
            at: Date.now(),
        });
    };

    const schedule = (): void => {
        if (timer !== undefined) {
            window.clearTimeout(timer);
        }
        timer = window.setTimeout(persist, 180);
    };

    const freeze = (): void => {
        if (timer !== undefined) {
            window.clearTimeout(timer);
        }
        persist();
        frozen = true;
    };

    scroller.addEventListener('scroll', schedule, { passive: true });
    activeReadPositionFreezers.set(scroller, freeze);
    window.requestAnimationFrame(persist);

    return Disposable.create(() => {
        if (activeReadPositionFreezers.get(scroller) === freeze) {
            activeReadPositionFreezers.delete(scroller);
        }
        freeze();
        scroller.removeEventListener('scroll', schedule);
    });
}
