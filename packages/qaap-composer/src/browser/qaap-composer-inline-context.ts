// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { composerInlineContext, type StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { QaapComposerInlineTokens } from '../common/qaap-composer-inline-tokens';

export interface QaapComposerInlineContextOptions {
    readonly input: HTMLTextAreaElement;
    /** The live list of what goes with the message. */
    readonly getContext: () => StickyComposerContextEntry[];
    readonly setDraft: (value: string) => void;
}

/**
 * Keeps the plugins and MCP servers of a message and their names in its text the same: they have no chip of their own, so a
 * name the user deletes takes its plugin with it (and undo gives both back), and one attached from anywhere is written.
 * Install it before the other `input` listeners, which read the list.
 */
export function attachComposerInlineContext({ input, getContext, setDraft }: QaapComposerInlineContextOptions): Disposable {
    const removed = new Map<string, StickyComposerContextEntry>();

    const isWritten = (entry: StickyComposerContextEntry): boolean => QaapComposerInlineTokens.has(input.value, composerInlineContext(entry)!.name);

    const writeMissing = (): void => {
        const missing = getContext().filter(entry => composerInlineContext(entry) && !isWritten(entry));
        if (missing.length === 0) {
            return;
        }
        const { selectionStart, selectionEnd } = input;
        const atEnd = selectionStart === input.value.length;
        for (const entry of missing) {
            const token = QaapComposerInlineTokens.fileText(composerInlineContext(entry)!.name);
            input.value = QaapComposerInlineTokens.insertToken(input.value, input.value.length, token).value;
        }
        if (!atEnd) {
            input.setSelectionRange(selectionStart, selectionEnd);
        }
        setDraft(input.value);
    };

    const onInput = (event: Event): void => {
        const typed = typeof (event as InputEvent).inputType === 'string';
        if (!typed && input.value) {
            // Text written by Qaap (an improved prompt, an older message) says nothing about what the user wants to go with it.
            writeMissing();
            return;
        }
        const context = getContext();
        for (let index = context.length - 1; index >= 0; index--) {
            const entry = context[index];
            const inline = composerInlineContext(entry);
            if (inline && !isWritten(entry)) {
                context.splice(index, 1);
                removed.set(`${inline.kind}:${inline.id}`, entry);
                entry.mcp?.setAttached(false);
            }
        }
        for (const [key, entry] of removed) {
            if (isWritten(entry)) {
                removed.delete(key);
                if (!context.some(other => composerInlineContext(other)?.id === composerInlineContext(entry)!.id)) {
                    context.push(entry);
                    entry.mcp?.setAttached(true);
                }
            }
        }
    };

    writeMissing();
    input.addEventListener('input', onInput);
    return Disposable.create(() => input.removeEventListener('input', onInput));
}
