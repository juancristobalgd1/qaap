// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

/** A match spans adjacent text runs, which may have different formatting. */
export function* findTextOffsets(text: string, query: string): Iterable<[start: number, end: number]> {
    const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const match of text.matchAll(new RegExp(literal, 'giu'))) {
        yield [match.index!, match.index! + match[0].length];
    }
}

export function textRange(nodes: readonly Text[], start: number, end: number): Range | undefined {
    const range = document.createRange();
    let offset = 0;
    for (const node of nodes) {
        const nextOffset = offset + node.length;
        if (start >= offset && start < nextOffset) {
            range.setStart(node, start - offset);
        }
        if (end > offset && end <= nextOffset) {
            range.setEnd(node, end - offset);
            return range;
        }
        offset = nextOffset;
    }
    return undefined;
}

let fallbackMatch: Range | undefined;
let currentMatch: Range | undefined;

/** Viewport rectangle of the match highlighted last (the agent cursor glides there), or undefined when none is shown. */
export function officeFindRect(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined {
    const box = currentMatch?.getBoundingClientRect();
    return box && box.width > 0 && box.height > 0 ? { left: box.left, top: box.top, width: box.width, height: box.height } : undefined;
}

export function highlightText(range: Range | undefined): void {
    currentMatch = range;
    CSS.highlights?.delete('office-find');
    if (fallbackMatch) {
        const selection = document.getSelection();
        if (selection?.rangeCount && selection.getRangeAt(0) === fallbackMatch) {
            selection.removeAllRanges();
        }
        fallbackMatch = undefined;
    }
    if (!range) {
        return;
    }
    if (typeof Highlight !== 'undefined') {
        CSS.highlights?.set('office-find', new Highlight(range));
    } else {
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        fallbackMatch = range;
    }
    range.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' });
}
