// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { findTextOffsets, textRange } from './office-text-search';

/** Ranges for each match of `query` in the text of a rendered slide, in reading order. */
export function slideTextRanges(host: Element, query: string, limit: number): Range[] {
    const walker = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push(node as Text);
        text += (node as Text).data;
    }
    const ranges: Range[] = [];
    for (const [start, end] of findTextOffsets(text, query)) {
        if (ranges.length >= limit) {
            break;
        }
        const range = textRange(nodes, start, end);
        if (range) {
            ranges.push(range);
        }
    }
    return ranges;
}
