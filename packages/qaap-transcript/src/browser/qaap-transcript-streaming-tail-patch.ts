// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { recordTranscriptRenderMetric } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-render-metrics';
import { patchTranscriptMarkdownCodeBlockCard, TRANSCRIPT_CODE_BLOCK_CARD_CLASS, TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS } from './qaap-transcript-rich-content-ui';

/** Outcome of one {@link patchTranscriptStreamingTailHtml} call, for metrics and specs. */
export interface TranscriptStreamingTailPatchResult {
    /** Blocks whose sanitized HTML did not change: their (enhanced) DOM was kept as is. */
    readonly reused: number;
    /** Streaming code fences grown in place inside their existing code-block card. */
    readonly codePatched: number;
    /** Long lists and tables that kept their unchanged leading items or rows; absent when there were none. */
    readonly rowsPatched?: number;
    /** Blocks swapped for freshly parsed nodes (still to be enhanced by the caller). */
    readonly replaced: number;
    /** `true` when the whole tail was re-set with `innerHTML` (first tick or unexpected DOM shape). */
    readonly fullReset: boolean;
}

/** Sanitized top-level block HTML last applied to each tail container. */
const tailBlockHtmlCache = new WeakMap<HTMLElement, readonly string[]>();

/** Below this many child nodes (items or rows, and the whitespace between them) replacing the whole block is cheap. */
export const TRANSCRIPT_STREAMING_ROW_PATCH_MIN_NODES = 16;

/** What a long list or table looked like in the sanitized HTML, so the next tick finds the first row that changed. */
interface StreamingRowsSource {
    /** The element whose children are the rows: the list itself, or the table's only body. */
    readonly rowsParent: Element;
    /** Everything around the rows (opening tag, table head): it must not change for the rows to be reused. */
    readonly shell: string;
    /** One entry per child node of {@link rowsParent}. */
    readonly rows: readonly string[];
}

/** Keyed by the mounted list or table, which keeps its identity when enhancement wraps it in a scroller. */
const rowsSourceCache = new WeakMap<Element, StreamingRowsSource>();

function readStreamingRowsSource(block: Element): StreamingRowsSource | undefined {
    let rowsParent: Element | undefined;
    let shell = (block.cloneNode(false) as Element).outerHTML;
    if (block.tagName === 'UL' || block.tagName === 'OL') {
        rowsParent = block;
    } else if (block.tagName === 'TABLE' && block.children.length === 2
        && block.children[0].tagName === 'THEAD' && block.children[1].tagName === 'TBODY') {
        rowsParent = block.children[1];
        shell += block.children[0].outerHTML + (rowsParent.cloneNode(false) as Element).outerHTML;
    }
    if (!rowsParent || rowsParent.childNodes.length < TRANSCRIPT_STREAMING_ROW_PATCH_MIN_NODES) {
        return undefined;
    }
    const rows = Array.from(rowsParent.childNodes, node => node.nodeType === node.ELEMENT_NODE
        ? (node as Element).outerHTML
        : `#${node.nodeType}:${node.nodeValue ?? ''}`);
    return { rowsParent, shell, rows };
}

/**
 * Grows a long streaming list or table in place: a markdown answer appends to its last item or row, and replacing the
 * whole block made the browser lay out every row again on each tick. The leading rows whose sanitized HTML did not
 * change stay mounted (as unchanged blocks do); everything from the first difference on comes from `next`.
 */
function patchStreamingRows(existing: Element, source: StreamingRowsSource): boolean {
    const mounted = existing.classList.contains(TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS) && existing.childNodes.length === 1
        ? existing.children[0]
        : existing;
    const previous = mounted && rowsSourceCache.get(mounted);
    if (!previous || previous.shell !== source.shell || previous.rowsParent.childNodes.length !== previous.rows.length) {
        return false;
    }
    let keep = 0;
    while (keep < previous.rows.length && keep < source.rows.length && previous.rows[keep] === source.rows[keep]) {
        keep++;
    }
    if (keep === 0) {
        return false;
    }
    const target = previous.rowsParent;
    while (target.childNodes.length > keep) {
        target.lastChild!.remove();
    }
    target.append(...Array.from(source.rowsParent.childNodes).slice(keep));
    rowsSourceCache.set(mounted, { ...source, rowsParent: target });
    return true;
}

/**
 * Applies the worker's sanitized HTML for the open markdown tail block by block instead of a
 * blanket `tail.innerHTML =`. A block whose sanitized HTML matches the previous tick keeps its
 * DOM — including whatever {@link enhanceTranscriptMarkdownRichContent} turned it into, which is
 * a pure function of that HTML; a streaming fence whose code grew is patched line by line inside
 * its code-block card; a long list or table keeps its unchanged leading rows; anything else is replaced with the new parsed node.
 *
 * The previous tail must still have exactly one DOM child per cached block (rich enhancement is
 * 1:1 at the top level); a capture chip or any other foreign element breaks that, so the tail
 * falls back to a full reset, as does non-whitespace top-level text in the new HTML.
 */
export function patchTranscriptStreamingTailHtml(tail: HTMLElement, tailHtml: string): TranscriptStreamingTailPatchResult {
    const template = tail.ownerDocument.createElement('template');
    template.innerHTML = tailHtml;
    const nextBlocks = Array.from(template.content.children);
    const nextHtml = nextBlocks.map(block => block.outerHTML);
    const previousHtml = tailBlockHtmlCache.get(tail);
    const hasLooseText = Array.from(template.content.childNodes)
        .some(node => node.nodeType === node.TEXT_NODE && node.textContent?.trim());
    // Only element children are compared: markdown-it separates blocks with whitespace text nodes.
    if (!previousHtml || hasLooseText || tail.children.length !== previousHtml.length) {
        tail.innerHTML = tailHtml;
        if (hasLooseText) {
            tailBlockHtmlCache.delete(tail);
        } else {
            tailBlockHtmlCache.set(tail, nextHtml);
        }
        recordTranscriptRenderMetric('markdown_tail_full_reset');
        return { reused: 0, codePatched: 0, replaced: nextBlocks.length, fullReset: true };
    }

    const current = Array.from(tail.children) as HTMLElement[];
    let reused = 0;
    let codePatched = 0;
    let rowsPatched = 0;
    let replaced = 0;
    for (let index = 0; index < nextBlocks.length; index++) {
        const next = nextBlocks[index];
        const existing = current[index];
        if (!existing) {
            tail.append(next);
            replaced++;
            continue;
        }
        if (previousHtml[index] === nextHtml[index]) {
            reused++;
            continue;
        }
        if (next.tagName === 'PRE'
            && existing.classList.contains(TRANSCRIPT_CODE_BLOCK_CARD_CLASS)
            && patchTranscriptMarkdownCodeBlockCard(existing, next as HTMLPreElement)) {
            codePatched++;
            continue;
        }
        const rowsSource = readStreamingRowsSource(next);
        if (rowsSource && patchStreamingRows(existing, rowsSource)) {
            rowsPatched++;
            continue;
        }
        if (rowsSource) {
            rowsSourceCache.set(next, rowsSource);
        }
        existing.replaceWith(next);
        replaced++;
    }
    for (let index = current.length - 1; index >= nextBlocks.length; index--) {
        current[index].remove();
    }
    tailBlockHtmlCache.set(tail, nextHtml);
    if (reused > 0) {
        recordTranscriptRenderMetric('markdown_tail_block_reused');
    }
    if (codePatched > 0) {
        recordTranscriptRenderMetric('markdown_tail_code_patched');
    }
    if (rowsPatched > 0) {
        recordTranscriptRenderMetric('markdown_tail_rows_patched');
    }
    if (replaced > 0) {
        recordTranscriptRenderMetric('markdown_tail_block_replaced');
    }
    return { reused, codePatched, ...(rowsPatched > 0 ? { rowsPatched } : {}), replaced, fullReset: false };
}
