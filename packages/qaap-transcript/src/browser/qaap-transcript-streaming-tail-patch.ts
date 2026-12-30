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

/** Full raw sanitized tail HTML last applied to each tail container, for O(delta) fast-path patching. */
const tailRawHtmlCache = new WeakMap<HTMLElement, string>();

/** Minimum raw HTML length before activating the O(delta) single-block fast-path. */
const FAST_TAIL_MIN_LENGTH = 512;

function commonPrefixLength(a: string, b: string, start = 0): number {
    const limit = Math.min(a.length, b.length);
    let i = start;
    while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
        i++;
    }
    return i;
}

/**
 * Finds the last opening tag matching `tagPrefix` (e.g. `<p`, `<li`, `<tr`) at or before `maxPos`
 * and strictly after `minPos`, requiring a tag boundary (`>` or `' '`) so `<p` never matches `<pre`
 * or `<picture`, `<li` never matches `<link`, and `<tr` never matches `<track`.
 */
function lastIndexOfTagOpen(html: string, tagPrefix: string, minPos: number, maxPos: number): number {
    let searchFrom = maxPos;
    while (searchFrom > minPos) {
        const idx = html.lastIndexOf(tagPrefix, searchFrom);
        if (idx <= minPos) {
            return -1;
        }
        const after = html[idx + tagPrefix.length];
        if (after === '>' || after === ' ') {
            return idx;
        }
        searchFrom = idx - 1;
    }
    return -1;
}

/** Last decoded code text per enhanced code-block card (WeakMap so we never add data-* attrs that break isEqualNode). */
const codeBlockTextCache = new WeakMap<Element, string>();

/** Last known childNodes length for fast-patched list/table/blockquote containers, to detect foreign DOM edits. */
const fastChildCountCache = new WeakMap<Element, number>();

/**
 * Fast-path for a single growing `<ul>`, `<ol>`, `<blockquote>`, or `<table>` in the tail.
 * Avoids parsing the entire 60KB HTML string into `<template>` and calling `.outerHTML` on every
 * unchanged item/row on every streaming tick.
 */
function tryFastPatchSingleWrapperBlock(
    tail: HTMLElement,
    prevHtml: string,
    nextHtml: string,
): TranscriptStreamingTailPatchResult | undefined {
    if (tail.children.length !== 1 || prevHtml.length < FAST_TAIL_MIN_LENGTH || nextHtml.length < FAST_TAIL_MIN_LENGTH) {
        return undefined;
    }
    const existing = tail.children[0] as HTMLElement;
    let bodyOpen: string;
    let closeTag: string;
    let childMarker: string;
    let shellOpen: string;
    let shellClose: string;
    let rowsParent: Element;
    let isCodeBlock = false;
    let isTable = false;

    const preSuffix = nextHtml.endsWith('</code></pre>\n') ? '</code></pre>\n' : '</code></pre>';
    if (prevHtml.startsWith('<pre><code') && nextHtml.startsWith('<pre><code')
        && prevHtml.endsWith(preSuffix) && nextHtml.endsWith(preSuffix)) {
        if (!existing.classList.contains(TRANSCRIPT_CODE_BLOCK_CARD_CLASS) && existing.tagName !== 'PRE') {
            return undefined;
        }
        const prevOpenEnd = prevHtml.indexOf('>', 10);
        const nextOpenEnd = nextHtml.indexOf('>', 10);
        if (prevOpenEnd === -1 || nextOpenEnd !== prevOpenEnd || prevHtml.slice(0, prevOpenEnd + 1) !== nextHtml.slice(0, nextOpenEnd + 1)) {
            return undefined;
        }
        isCodeBlock = true;
        bodyOpen = prevHtml.slice(0, prevOpenEnd + 1);
        closeTag = preSuffix;
        childMarker = '';
        shellOpen = bodyOpen;
        shellClose = closeTag;
        rowsParent = existing;
    } else if (prevHtml.startsWith('<ul>') && nextHtml.startsWith('<ul>') && existing.tagName === 'UL') {
        const suffix = nextHtml.endsWith('</ul>\n') ? '</ul>\n' : '</ul>';
        if (!prevHtml.endsWith(suffix) || !nextHtml.endsWith(suffix)) {
            return undefined;
        }
        bodyOpen = prevHtml.startsWith('<ul>\n') && nextHtml.startsWith('<ul>\n') ? '<ul>\n' : '<ul>';
        if (prevHtml.indexOf('<ul', bodyOpen.length) !== -1 || nextHtml.indexOf('<ul', bodyOpen.length) !== -1
            || prevHtml.indexOf('<ol', bodyOpen.length) !== -1 || nextHtml.indexOf('<ol', bodyOpen.length) !== -1) {
            return undefined;
        }
        closeTag = suffix;
        childMarker = '<li';
        shellOpen = '<ul>';
        shellClose = '</ul>';
        rowsParent = existing;
    } else if (prevHtml.startsWith('<ol') && nextHtml.startsWith('<ol') && existing.tagName === 'OL') {
        const prevOpenEnd = prevHtml.indexOf('>');
        const nextOpenEnd = nextHtml.indexOf('>');
        if (prevOpenEnd === -1 || nextOpenEnd !== prevOpenEnd || prevHtml.slice(0, prevOpenEnd + 1) !== nextHtml.slice(0, nextOpenEnd + 1)) {
            return undefined;
        }
        const suffix = nextHtml.endsWith('</ol>\n') ? '</ol>\n' : '</ol>';
        if (!prevHtml.endsWith(suffix) || !nextHtml.endsWith(suffix)) {
            return undefined;
        }
        const openTag = prevHtml.slice(0, prevOpenEnd + 1);
        bodyOpen = prevHtml.startsWith(`${openTag}\n`) && nextHtml.startsWith(`${openTag}\n`) ? `${openTag}\n` : openTag;
        if (prevHtml.indexOf('<ol', bodyOpen.length) !== -1 || nextHtml.indexOf('<ol', bodyOpen.length) !== -1
            || prevHtml.indexOf('<ul', bodyOpen.length) !== -1 || nextHtml.indexOf('<ul', bodyOpen.length) !== -1) {
            return undefined;
        }
        closeTag = suffix;
        childMarker = '<li';
        shellOpen = openTag;
        shellClose = '</ol>';
        rowsParent = existing;
    } else if (prevHtml.startsWith('<blockquote>\n') && nextHtml.startsWith('<blockquote>\n') && existing.tagName === 'BLOCKQUOTE') {
        const suffix = nextHtml.endsWith('</blockquote>\n') ? '</blockquote>\n' : '</blockquote>';
        if (!prevHtml.endsWith(suffix) || !nextHtml.endsWith(suffix)) {
            return undefined;
        }
        bodyOpen = '<blockquote>\n';
        if (prevHtml.indexOf('<blockquote', bodyOpen.length) !== -1 || nextHtml.indexOf('<blockquote', bodyOpen.length) !== -1) {
            return undefined;
        }
        for (const nested of ['<ul', '<ol', '<pre', '<table']) {
            if (prevHtml.indexOf(nested, bodyOpen.length) !== -1 || nextHtml.indexOf(nested, bodyOpen.length) !== -1) {
                return undefined;
            }
        }
        closeTag = suffix;
        childMarker = '<p';
        shellOpen = '<blockquote>';
        shellClose = '</blockquote>';
        rowsParent = existing;
    } else if (prevHtml.startsWith('<table>') && nextHtml.startsWith('<table>')) {
        const mounted = existing.classList.contains(TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS) && existing.childNodes.length === 1
            ? existing.children[0]
            : existing;
        if (!mounted || mounted.tagName !== 'TABLE' || mounted.children.length !== 2
            || mounted.children[0].tagName !== 'THEAD' || mounted.children[1].tagName !== 'TBODY') {
            return undefined;
        }
        const tbodyTag = '<tbody>';
        const prevTbody = prevHtml.indexOf(tbodyTag);
        const nextTbody = nextHtml.indexOf(tbodyTag);
        if (prevTbody === -1 || nextTbody !== prevTbody || prevHtml.slice(0, prevTbody) !== nextHtml.slice(0, nextTbody)) {
            return undefined;
        }
        let suffix: string | undefined;
        for (const candidate of ['</tbody>\n</table>\n', '</tbody></table>\n', '</tbody></table>']) {
            if (prevHtml.endsWith(candidate) && nextHtml.endsWith(candidate)) {
                suffix = candidate;
                break;
            }
        }
        if (!suffix) {
            return undefined;
        }
        isTable = true;
        bodyOpen = prevHtml.slice(0, prevTbody + tbodyTag.length);
        if (prevHtml.indexOf('<table', bodyOpen.length) !== -1 || nextHtml.indexOf('<table', bodyOpen.length) !== -1) {
            return undefined;
        }
        closeTag = suffix;
        childMarker = '<tr';
        shellOpen = '<table><tbody>';
        shellClose = '</tbody></table>';
        rowsParent = mounted.children[1];
    } else {
        return undefined;
    }

    const bodyStart = bodyOpen.length;
    const prevBodyEnd = prevHtml.length - closeTag.length;
    const nextBodyEnd = nextHtml.length - closeTag.length;

    if (isCodeBlock) {
        if (nextHtml.length < prevHtml.length || !nextHtml.startsWith(prevHtml.slice(0, prevBodyEnd))) {
            return undefined;
        }
        if (existing.tagName === 'PRE') {
            const codeEl = existing.querySelector('code') ?? existing;
            const rawDelta = nextHtml.slice(prevBodyEnd, nextBodyEnd);
            const tmp = tail.ownerDocument.createElement('template');
            tmp.innerHTML = rawDelta;
            const deltaText = tmp.content.textContent ?? '';
            if (codeEl.lastChild && codeEl.lastChild.nodeType === 3) {
                codeEl.lastChild.nodeValue = (codeEl.lastChild.nodeValue ?? '') + deltaText;
            } else {
                codeEl.append(deltaText);
            }
            tailRawHtmlCache.set(tail, nextHtml);
            tailBlockHtmlCache.delete(tail);
            recordTranscriptRenderMetric('markdown_tail_code_patched');
            return { reused: 0, codePatched: 1, replaced: 0, fullReset: false };
        }
        const rawDelta = nextHtml.slice(prevBodyEnd, nextBodyEnd);
        const tmp = tail.ownerDocument.createElement('template');
        tmp.innerHTML = `${bodyOpen}${rawDelta}${closeTag}`;
        const deltaPre = tmp.content.firstElementChild as HTMLPreElement | null;
        if (!deltaPre) {
            return undefined;
        }
        const deltaText = (deltaPre.querySelector('code') ?? deltaPre).textContent ?? '';
        const existingCode = codeBlockTextCache.get(existing);
        const fullCode = existingCode !== undefined ? existingCode + deltaText : undefined;
        if (fullCode === undefined) {
            const fullTmp = tail.ownerDocument.createElement('template');
            fullTmp.innerHTML = nextHtml;
            const fullPre = fullTmp.content.firstElementChild as HTMLPreElement | null;
            if (!fullPre || !patchTranscriptMarkdownCodeBlockCard(existing, fullPre)) {
                return undefined;
            }
            codeBlockTextCache.set(existing, (fullPre.querySelector('code') ?? fullPre).textContent ?? '');
            tailRawHtmlCache.set(tail, nextHtml);
            tailBlockHtmlCache.delete(tail);
            recordTranscriptRenderMetric('markdown_tail_code_patched');
            return { reused: 0, codePatched: 1, replaced: 0, fullReset: false };
        }
        const synthPre = tail.ownerDocument.createElement('pre');
        const synthCode = tail.ownerDocument.createElement('code');
        const langMatch = /class="([^"]*)"/.exec(bodyOpen);
        if (langMatch) {
            synthCode.className = langMatch[1];
        }
        synthCode.textContent = fullCode;
        synthPre.append(synthCode);
        if (!patchTranscriptMarkdownCodeBlockCard(existing, synthPre)) {
            return undefined;
        }
        codeBlockTextCache.set(existing, fullCode);
        tailRawHtmlCache.set(tail, nextHtml);
        tailBlockHtmlCache.delete(tail);
        recordTranscriptRenderMetric('markdown_tail_code_patched');
        return { reused: 0, codePatched: 1, replaced: 0, fullReset: false };
    }

    const mountedEl = isTable && existing.classList.contains(TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS)
        ? existing.children[0]
        : existing;
    const expectedChildCount = fastChildCountCache.get(rowsParent) ?? rowsSourceCache.get(mountedEl)?.rows.length;
    if (expectedChildCount !== undefined && rowsParent.childNodes.length !== expectedChildCount) {
        fastChildCountCache.delete(rowsParent);
        return undefined;
    }

    const prefixEnd = commonPrefixLength(prevHtml, nextHtml, bodyStart);
    const maxSafe = Math.min(prefixEnd, prevBodyEnd, nextBodyEnd);
    const cutPos = lastIndexOfTagOpen(prevHtml, childMarker, bodyStart, maxSafe);
    if (cutPos <= bodyStart) {
        return undefined;
    }
    const oldTailSlice = prevHtml.slice(cutPos, prevBodyEnd);
    const newTailSlice = nextHtml.slice(cutPos, nextBodyEnd);

    const oldTpl = tail.ownerDocument.createElement('template');
    oldTpl.innerHTML = `${shellOpen}${oldTailSlice}${shellClose}`;
    const oldContainer = isTable ? oldTpl.content.querySelector('tbody') : oldTpl.content.firstElementChild;
    const newTpl = tail.ownerDocument.createElement('template');
    newTpl.innerHTML = `${shellOpen}${newTailSlice}${shellClose}`;
    const newContainer = isTable ? newTpl.content.querySelector('tbody') : newTpl.content.firstElementChild;
    if (!oldContainer || !newContainer) {
        return undefined;
    }
    const removeCount = oldContainer.childNodes.length;
    if (removeCount > rowsParent.childNodes.length) {
        return undefined;
    }
    for (let i = 0; i < removeCount; i++) {
        rowsParent.lastChild?.remove();
    }
    rowsParent.append(...Array.from(newContainer.childNodes));
    fastChildCountCache.set(rowsParent, rowsParent.childNodes.length);
    rowsSourceCache.delete(isTable && existing.classList.contains(TRANSCRIPT_MARKDOWN_TABLE_SCROLL_CLASS) ? existing.children[0] : existing);
    tailRawHtmlCache.set(tail, nextHtml);
    tailBlockHtmlCache.delete(tail);
    recordTranscriptRenderMetric('markdown_tail_rows_patched');
    return { reused: 0, codePatched: 0, rowsPatched: 1, replaced: 0, fullReset: false };
}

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
/**
 * Fast-path for a sequence of sibling `<blockquote>...</blockquote>` blocks growing at the end.
 * Avoids parsing all prior blockquotes into `<template>` and calling `.outerHTML` on every tick.
 */
function tryFastPatchSiblingBlockquotes(
    tail: HTMLElement,
    prevHtml: string,
    nextHtml: string,
): TranscriptStreamingTailPatchResult | undefined {
    if (tail.children.length < 2
        || prevHtml.length < FAST_TAIL_MIN_LENGTH
        || nextHtml.length < FAST_TAIL_MIN_LENGTH
        || !prevHtml.startsWith('<blockquote>\n')
        || !nextHtml.startsWith('<blockquote>\n')) {
        return undefined;
    }
    const lastChild = tail.children[tail.children.length - 1];
    if (lastChild.tagName !== 'BLOCKQUOTE') {
        return undefined;
    }
    const prefixEnd = commonPrefixLength(prevHtml, nextHtml, 0);
    const closeMarker = '</blockquote>';
    const searchFrom = Math.min(prefixEnd, prevHtml.length) - closeMarker.length;
    if (searchFrom < 0) {
        return undefined;
    }
    const lastClosed = prevHtml.lastIndexOf(closeMarker, searchFrom);
    if (lastClosed < 0) {
        return undefined;
    }
    // Cut right after the last identical `</blockquote>`, keeping any trailing `\n` inside the
    // replaced slice so inter-block whitespace text nodes stay exact for settle isEqualNode checks.
    const cutPos = lastClosed + closeMarker.length;
    if (cutPos > prefixEnd) {
        return undefined;
    }
    const oldTailSlice = prevHtml.slice(cutPos);
    const newTailSlice = nextHtml.slice(cutPos);
    if (oldTailSlice.length > prevHtml.length * 0.5 && newTailSlice.length > nextHtml.length * 0.5) {
        return undefined;
    }
    // Only apply when the trailing slice is strictly sibling blockquotes (no unexpected foreign blocks).
    if (oldTailSlice.trim().length > 0 && !oldTailSlice.trimStart().startsWith('<blockquote>')) {
        return undefined;
    }
    if (newTailSlice.trim().length > 0 && !newTailSlice.trimStart().startsWith('<blockquote>')) {
        return undefined;
    }
    const oldTpl = tail.ownerDocument.createElement('template');
    oldTpl.innerHTML = oldTailSlice;
    const newTpl = tail.ownerDocument.createElement('template');
    newTpl.innerHTML = newTailSlice;
    const removeCount = oldTpl.content.childNodes.length;
    if (removeCount > tail.childNodes.length) {
        return undefined;
    }
    if (removeCount > 0 && tail.lastChild?.nodeType !== oldTpl.content.lastChild?.nodeType) {
        return undefined;
    }
    for (let i = 0; i < removeCount; i++) {
        tail.lastChild?.remove();
    }
    tail.append(...Array.from(newTpl.content.childNodes));
    tailRawHtmlCache.set(tail, nextHtml);
    tailBlockHtmlCache.delete(tail);
    recordTranscriptRenderMetric('markdown_tail_block_reused');
    return {
        reused: Math.max(0, tail.children.length - newTpl.content.children.length),
        codePatched: 0,
        replaced: newTpl.content.children.length,
        fullReset: false,
    };
}

export function patchTranscriptStreamingTailHtml(tail: HTMLElement, tailHtml: string): TranscriptStreamingTailPatchResult {
    const prevRawHtml = tailRawHtmlCache.get(tail);
    if (prevRawHtml !== undefined) {
        if (prevRawHtml === tailHtml) {
            return { reused: tail.children.length, codePatched: 0, replaced: 0, fullReset: false };
        }
        const fastResult = tryFastPatchSingleWrapperBlock(tail, prevRawHtml, tailHtml)
            ?? tryFastPatchSiblingBlockquotes(tail, prevRawHtml, tailHtml);
        if (fastResult) {
            return fastResult;
        }
    }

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
            tailRawHtmlCache.delete(tail);
        } else {
            tailBlockHtmlCache.set(tail, nextHtml);
            tailRawHtmlCache.set(tail, tailHtml);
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
            // Preserve the inter-block whitespace text node from markdown-it so settleStreamingMarkdownBlocks
            // matches `expected.childNodes` one-to-one without replacing the mounted DOM.
            const prevSibling = next.previousSibling;
            if (prevSibling && prevSibling.nodeType === 3 && !prevSibling.nodeValue?.trim()
                && (!tail.lastChild || tail.lastChild.nodeType !== 3)) {
                tail.append(prevSibling.cloneNode(true));
            }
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
    const lastTemplateNode = template.content.lastChild;
    if (lastTemplateNode && lastTemplateNode.nodeType === 3 && !lastTemplateNode.nodeValue?.trim()
        && (!tail.lastChild || tail.lastChild.nodeType !== 3)) {
        tail.append(lastTemplateNode.cloneNode(true));
    }
    tailBlockHtmlCache.set(tail, nextHtml);
    tailRawHtmlCache.set(tail, tailHtml);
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
