// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { resolveMarkdownStreamStablePrefixLength } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-streaming-markdown';

/** Incremental accumulator for a single open streaming tail block (list, table, blockquote, code fence). */
export interface TranscriptStreamingTailCache {
    readonly stableLength: number;
    readonly kind: 'code-fence' | 'table' | 'ul' | 'ol' | 'blockquote';
    /** Character length inside `content.slice(stableLength)` of the committed source prefix. */
    readonly committedLength: number;
    /** Opening wrapper HTML (e.g. `<ul>`, `<table><thead>...</thead><tbody>`, `<pre><code>`). */
    readonly htmlPrefix: string;
    /** Sanitized HTML of the committed lines/rows/items inside the wrapper. */
    readonly htmlBody: string;
    /** Closing wrapper HTML (e.g. `</ul>`, `</tbody></table>`, `</code></pre>`). */
    readonly htmlSuffix: string;
    /** Table header + alignment separator lines needed to render incremental table rows. */
    readonly tableHeader?: string;
    /** Opening fence line (e.g. ```` ```typescript ````). */
    readonly fenceOpen?: string;
    /** Closing fence marker (e.g. ```` ``` ````). */
    readonly fenceMarker?: string;
    /** List marker char/delimiter (`-`, `*`, `+`, `.`, `)`) for homogeneous list detection. */
    readonly listMarker?: string;
    /** Whether the cached list is loose (`<li><p>...</p></li>`) or tight (`<li>...</li>`). */
    readonly listLoose?: boolean;
}

/** Accumulated frozen-prefix render, carried across ticks so each tick only parses the new segment. */
export interface TranscriptStreamingFrozenCache {
    readonly stableLength: number;
    readonly frozenHtml: string;
    readonly tailCache?: TranscriptStreamingTailCache;
}

export interface TranscriptStreamingMarkdownPatch {
    readonly stableLength: number;
    readonly totalLength: number;
    /** Full frozen-prefix HTML; present only when the stable boundary advanced since the last patch. */
    readonly frozenHtml?: string;
    /** HTML for only the newly frozen segment when the previous cache matched. */
    readonly frozenHtmlAppend?: string;
    readonly tailHtml: string;
    /** Accumulator to remember for the next tick — present whenever {@link frozenHtml} or {@link tailCache} changed. */
    readonly nextFrozenCache?: TranscriptStreamingFrozenCache;
}

const FENCE_OPEN_RE = /^(\s{0,3}(`{3,}|~{3,})[^\n]*)\n/;
const TABLE_HEADER_RE = /^(\|[^\n]+\|\n\|[\s:|\-]+\|\n)/;
const UL_MARKER_RE = /^([-*+]) /;
const OL_MARKER_RE = /^\d+([.)]) /;
const BLOCKQUOTE_LINE_RE = /^>/;

function extractBetween(html: string, openTag: string, closeTag: string): string | undefined {
    const start = html.indexOf(openTag);
    if (start === -1) {
        return undefined;
    }
    const innerStart = start + openTag.length;
    const end = html.lastIndexOf(closeTag);
    if (end < innerStart) {
        return undefined;
    }
    return html.slice(innerStart, end);
}

function tryRenderIncrementalCodeFence(
    tail: string,
    stableLength: number,
    renderHtml: (markdown: string) => string,
    prev: TranscriptStreamingTailCache | undefined,
): { html: string; nextTailCache: TranscriptStreamingTailCache } | undefined {
    const openMatch = FENCE_OPEN_RE.exec(tail);
    if (!openMatch) {
        return undefined;
    }
    const fenceOpen = openMatch[1];
    const fenceMarker = openMatch[2];
    const bodyStart = openMatch[0].length;
    const body = tail.slice(bodyStart);
    // Ensure there is no closing fence anywhere in the tail yet.
    const fenceChar = fenceMarker[0];
    const minLen = fenceMarker.length;
    const closeCheck = new RegExp(`^\\s{0,3}${fenceChar}{${minLen},}\\s*$`, 'm');
    if (closeCheck.test(body)) {
        return undefined;
    }
    const lastNl = tail.lastIndexOf('\n');
    const committedLength = lastNl >= bodyStart ? lastNl + 1 : bodyStart;

    if (prev && prev.kind === 'code-fence'
        && prev.stableLength === stableLength
        && prev.fenceOpen === fenceOpen
        && prev.fenceMarker === fenceMarker
        && prev.committedLength <= committedLength
        && prev.committedLength >= bodyStart) {
        let htmlBody = prev.htmlBody;
        if (committedLength > prev.committedLength) {
            const delta = tail.slice(prev.committedLength, committedLength);
            const renderedDelta = renderHtml(`${fenceOpen}\n${delta}${fenceMarker}`);
            const innerDelta = extractBetween(renderedDelta, prev.htmlPrefix, prev.htmlSuffix);
            if (innerDelta === undefined) {
                return undefined;
            }
            htmlBody += innerDelta;
        }
        const activeLine = tail.slice(committedLength);
        let activeHtml = '';
        if (activeLine.length > 0) {
            const renderedActive = renderHtml(`${fenceOpen}\n${activeLine}\n${fenceMarker}`);
            const innerActive = extractBetween(renderedActive, prev.htmlPrefix, prev.htmlSuffix);
            if (innerActive === undefined) {
                return undefined;
            }
            // Strip the single trailing newline that markdown-it appends before the synthetic close fence.
            activeHtml = innerActive.endsWith('\n') ? innerActive.slice(0, -1) : innerActive;
        }
        const html = prev.htmlPrefix + htmlBody + activeHtml + prev.htmlSuffix;
        return {
            html,
            nextTailCache: { ...prev, committedLength, htmlBody },
        };
    }

    // Seed cache from a full sanitized render of the open fence.
    const full = renderHtml(tail);
    const codeOpenIdx = full.indexOf('<code');
    if (!full.startsWith('<pre>') || codeOpenIdx === -1) {
        return undefined;
    }
    const codeOpenEnd = full.indexOf('>', codeOpenIdx);
    const closeTag = '</code></pre>';
    const closeIdx = full.lastIndexOf(closeTag);
    if (codeOpenEnd === -1 || closeIdx <= codeOpenEnd) {
        return undefined;
    }
    const htmlPrefix = full.slice(0, codeOpenEnd + 1);
    const htmlSuffix = full.slice(closeIdx);
    const activeLine = tail.slice(committedLength);
    let htmlBody = full.slice(codeOpenEnd + 1, closeIdx);
    if (activeLine.length > 0) {
        const renderedActive = renderHtml(`${fenceOpen}\n${activeLine}\n${fenceMarker}`);
        const innerActive = extractBetween(renderedActive, htmlPrefix, closeTag);
        if (innerActive === undefined) {
            return undefined;
        }
        const activeHtml = innerActive.endsWith('\n') ? innerActive.slice(0, -1) : innerActive;
        if (htmlBody.endsWith(activeHtml)) {
            htmlBody = htmlBody.slice(0, htmlBody.length - activeHtml.length);
        } else {
            return undefined;
        }
    }
    return {
        html: full,
        nextTailCache: {
            stableLength,
            kind: 'code-fence',
            committedLength,
            htmlPrefix,
            htmlBody,
            htmlSuffix,
            fenceOpen,
            fenceMarker,
        },
    };
}

function isSimpleTableBody(body: string): boolean {
    if (!body) {
        return false;
    }
    const lines = body.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i === lines.length - 1 && line === '') {
            continue;
        }
        if (!line.startsWith('|')) {
            return false;
        }
    }
    return true;
}

function tryRenderIncrementalTable(
    tail: string,
    stableLength: number,
    renderHtml: (markdown: string) => string,
    prev: TranscriptStreamingTailCache | undefined,
): { html: string; nextTailCache: TranscriptStreamingTailCache } | undefined {
    const headerMatch = TABLE_HEADER_RE.exec(tail);
    if (!headerMatch) {
        return undefined;
    }
    const tableHeader = headerMatch[1];
    const bodyStart = tableHeader.length;
    const body = tail.slice(bodyStart);
    if (!isSimpleTableBody(body)) {
        return undefined;
    }
    const lastNl = tail.lastIndexOf('\n');
    if (lastNl < bodyStart) {
        return undefined;
    }
    const committedLength = lastNl + 1;
    const activeLine = tail.slice(committedLength);

    if (prev && prev.kind === 'table'
        && prev.stableLength === stableLength
        && prev.tableHeader === tableHeader
        && prev.committedLength <= committedLength
        && prev.committedLength >= bodyStart) {
        let htmlBody = prev.htmlBody;
        if (committedLength > prev.committedLength) {
            const delta = tail.slice(prev.committedLength, committedLength);
            const renderedDelta = renderHtml(tableHeader + delta);
            let innerDelta = extractBetween(renderedDelta, '<tbody>', '</tbody>');
            if (innerDelta === undefined) {
                return undefined;
            }
            if (htmlBody.endsWith('\n') && innerDelta.startsWith('\n')) {
                innerDelta = innerDelta.slice(1);
            }
            htmlBody += innerDelta;
        }
        let activeHtml = '';
        if (activeLine.length > 0) {
            const renderedActive = renderHtml(tableHeader + activeLine);
            let innerActive = extractBetween(renderedActive, '<tbody>', '</tbody>');
            if (innerActive === undefined) {
                return undefined;
            }
            if (htmlBody.endsWith('\n') && innerActive.startsWith('\n')) {
                innerActive = innerActive.slice(1);
            }
            activeHtml = innerActive;
        }
        return {
            html: prev.htmlPrefix + htmlBody + activeHtml + prev.htmlSuffix,
            nextTailCache: { ...prev, committedLength, htmlBody },
        };
    }

    const full = renderHtml(tail);
    const tbodyOpen = '<tbody>';
    const tbodyClose = '</tbody>';
    const tbodyStart = full.indexOf(tbodyOpen);
    const tbodyEnd = full.lastIndexOf(tbodyClose);
    if (tbodyStart === -1 || tbodyEnd <= tbodyStart) {
        return undefined;
    }
    const htmlPrefix = full.slice(0, tbodyStart + tbodyOpen.length);
    const htmlSuffix = full.slice(tbodyEnd);
    let htmlBody = full.slice(tbodyStart + tbodyOpen.length, tbodyEnd);
    if (activeLine.length > 0) {
        const renderedActive = renderHtml(tableHeader + activeLine);
        const innerActive = extractBetween(renderedActive, tbodyOpen, tbodyClose);
        if (innerActive === undefined) {
            return undefined;
        }
        if (htmlBody.endsWith(innerActive)) {
            htmlBody = htmlBody.slice(0, htmlBody.length - innerActive.length);
        } else {
            return undefined;
        }
    }
    return {
        html: full,
        nextTailCache: {
            stableLength,
            kind: 'table',
            committedLength,
            htmlPrefix,
            htmlBody,
            htmlSuffix,
            tableHeader,
        },
    };
}

function analyzeHomogeneousList(tail: string): {
    kind: 'ul' | 'ol';
    marker: string;
    loose: boolean;
    itemOffsets: number[];
} | undefined {
    const ulMatch = UL_MARKER_RE.exec(tail);
    const olMatch = !ulMatch ? OL_MARKER_RE.exec(tail) : undefined;
    if (!ulMatch && !olMatch) {
        return undefined;
    }
    const kind: 'ul' | 'ol' = ulMatch ? 'ul' : 'ol';
    const marker = ulMatch ? ulMatch[1] : olMatch![1];
    const itemRe = kind === 'ul'
        ? new RegExp(`^\\${marker} `)
        : new RegExp(`^\\d+\\${marker} `);

    const itemOffsets: number[] = [];
    let loose = false;
    let offset = 0;
    const lines = tail.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineEnd = offset + line.length + 1;
        if (itemRe.test(line)) {
            itemOffsets.push(offset);
        } else if (line.trim() === '') {
            if (i < lines.length - 1) {
                loose = true;
            }
        } else if (i === lines.length - 1 && (
            (kind === 'ul' && line === marker)
            || (kind === 'ol' && /^\d+[.)]?$/.test(line))
        )) {
            // Partial marker typing at the very end of the stream; treat as last active item.
        } else {
            // Multi-line/nested/fence/trailing paragraph: let full markdown-it handle it.
            return undefined;
        }
        offset = lineEnd;
    }
    if (itemOffsets.length < 2) {
        return undefined;
    }
    return { kind, marker, loose, itemOffsets };
}

function renderListItemsHtml(
    chunk: string,
    kind: 'ul' | 'ol',
    marker: string,
    loose: boolean,
    renderHtml: (markdown: string) => string,
): string | undefined {
    const closeTag = `</${kind}>`;
    if (loose) {
        // Prepend a dummy item separated by a blank line so markdown-it wraps every item in <p>.
        const sentinel = kind === 'ul' ? `${marker} _\n\n` : `1${marker} _\n\n`;
        const rendered = renderHtml(sentinel + chunk);
        const firstClose = rendered.indexOf('</li>');
        const listClose = rendered.lastIndexOf(closeTag);
        if (firstClose === -1 || listClose <= firstClose) {
            return undefined;
        }
        const afterFirst = firstClose + '</li>'.length;
        const start = rendered[afterFirst] === '\n' ? afterFirst + 1 : afterFirst;
        return rendered.slice(start, listClose);
    }
    const rendered = renderHtml(chunk);
    if (!rendered.startsWith(`<${kind}>`) && !rendered.startsWith(`<${kind} `)) {
        return undefined;
    }
    const openEnd = rendered.indexOf('>');
    const listClose = rendered.lastIndexOf(closeTag);
    if (openEnd === -1 || listClose <= openEnd) {
        return undefined;
    }
    const start = rendered[openEnd + 1] === '\n' ? openEnd + 2 : openEnd + 1;
    return rendered.slice(start, listClose);
}

function tryRenderIncrementalList(
    tail: string,
    stableLength: number,
    renderHtml: (markdown: string) => string,
    prev: TranscriptStreamingTailCache | undefined,
): { html: string; nextTailCache: TranscriptStreamingTailCache } | undefined {
    const info = analyzeHomogeneousList(tail);
    if (!info) {
        return undefined;
    }
    const { kind, marker, loose, itemOffsets } = info;
    const committedLength = itemOffsets[itemOffsets.length - 1];
    const closeTag = `</${kind}>`;

    if (prev && prev.kind === kind
        && prev.stableLength === stableLength
        && prev.listMarker === marker
        && prev.listLoose === loose
        && prev.committedLength <= committedLength
        && prev.committedLength > 0) {
        let htmlBody = prev.htmlBody;
        if (committedLength > prev.committedLength) {
            const delta = tail.slice(prev.committedLength, committedLength);
            const deltaHtml = renderListItemsHtml(delta, kind, marker, loose, renderHtml);
            if (deltaHtml === undefined) {
                return undefined;
            }
            htmlBody += deltaHtml;
        }
        const activeChunk = tail.slice(committedLength);
        const activeHtml = renderListItemsHtml(activeChunk, kind, marker, loose, renderHtml);
        if (activeHtml === undefined) {
            return undefined;
        }
        return {
            html: prev.htmlPrefix + htmlBody + activeHtml + prev.htmlSuffix,
            nextTailCache: { ...prev, committedLength, htmlBody },
        };
    }

    const full = renderHtml(tail);
    if (!full.startsWith(`<${kind}>`) && !full.startsWith(`<${kind} `)) {
        return undefined;
    }
    const openEnd = full.indexOf('>');
    const closeIdx = full.lastIndexOf(closeTag);
    if (openEnd === -1 || closeIdx <= openEnd) {
        return undefined;
    }
    const prefixEnd = full[openEnd + 1] === '\n' ? openEnd + 2 : openEnd + 1;
    const htmlPrefix = full.slice(0, prefixEnd);
    const htmlSuffix = full.slice(closeIdx);
    const activeChunk = tail.slice(committedLength);
    const activeHtml = renderListItemsHtml(activeChunk, kind, marker, loose, renderHtml);
    if (activeHtml === undefined) {
        return undefined;
    }
    const fullBody = full.slice(prefixEnd, closeIdx);
    if (!fullBody.endsWith(activeHtml)) {
        return undefined;
    }
    const htmlBody = fullBody.slice(0, fullBody.length - activeHtml.length);
    return {
        html: full,
        nextTailCache: {
            stableLength,
            kind,
            committedLength,
            htmlPrefix,
            htmlBody,
            htmlSuffix,
            listMarker: marker,
            listLoose: loose,
        },
    };
}

const NESTED_BLOCKQUOTE_CONSTRUCT_RE = /^(?:>|(?:[-*+]|\d+[.)])\s|(?:`{3,}|~{3,})|\||\s{4})/;

function analyzeSimpleBlockquote(tail: string): { committedLength: number; multiBlock: boolean } | undefined {
    if (!BLOCKQUOTE_LINE_RE.test(tail)) {
        return undefined;
    }
    let offset = 0;
    let lastBlankEnd = 0;
    let hasPlainBlankLine = false;
    let hasQuoteBlankLine = false;
    const lines = tail.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineEnd = offset + line.length + 1;
        if (BLOCKQUOTE_LINE_RE.test(line)) {
            const inner = line.replace(/^>\s?/, '');
            if (inner.trim() === '') {
                if (i < lines.length - 1) {
                    lastBlankEnd = lineEnd;
                    hasQuoteBlankLine = true;
                }
            } else if (NESTED_BLOCKQUOTE_CONSTRUCT_RE.test(inner)) {
                return undefined;
            }
        } else if (line.trim() === '') {
            if (i < lines.length - 1) {
                lastBlankEnd = lineEnd;
                hasPlainBlankLine = true;
            }
        } else {
            return undefined;
        }
        offset = lineEnd;
    }
    if (lastBlankEnd <= 0 || lastBlankEnd >= tail.length) {
        return undefined;
    }
    // Mixing `>` blank lines and plain blank lines is fine only when we split strictly on plain blank lines.
    if (hasPlainBlankLine && hasQuoteBlankLine) {
        return undefined;
    }
    return { committedLength: lastBlankEnd, multiBlock: hasPlainBlankLine };
}

function tryRenderIncrementalBlockquote(
    tail: string,
    stableLength: number,
    renderHtml: (markdown: string) => string,
    prev: TranscriptStreamingTailCache | undefined,
): { html: string; nextTailCache: TranscriptStreamingTailCache } | undefined {
    const info = analyzeSimpleBlockquote(tail);
    if (!info) {
        return undefined;
    }
    const { committedLength, multiBlock } = info;
    if (multiBlock) {
        // CommonMark closes a blockquote on a plain blank line, so each chunk renders as its own sibling <blockquote>.
        if (prev && prev.kind === 'blockquote'
            && prev.stableLength === stableLength
            && prev.htmlPrefix === ''
            && prev.htmlSuffix === ''
            && prev.committedLength <= committedLength
            && prev.committedLength > 0) {
            let htmlBody = prev.htmlBody;
            if (committedLength > prev.committedLength) {
                htmlBody += renderHtml(tail.slice(prev.committedLength, committedLength));
            }
            const activeHtml = renderHtml(tail.slice(committedLength));
            return {
                html: htmlBody + activeHtml,
                nextTailCache: { ...prev, committedLength, htmlBody },
            };
        }
        const committedHtml = renderHtml(tail.slice(0, committedLength));
        const activeHtml = renderHtml(tail.slice(committedLength));
        return {
            html: committedHtml + activeHtml,
            nextTailCache: {
                stableLength,
                kind: 'blockquote',
                committedLength,
                htmlPrefix: '',
                htmlBody: committedHtml,
                htmlSuffix: '',
            },
        };
    }

    const openTag = '<blockquote>\n';
    const closeTag = '</blockquote>';

    if (prev && prev.kind === 'blockquote'
        && prev.stableLength === stableLength
        && prev.htmlPrefix === openTag
        && prev.committedLength <= committedLength
        && prev.committedLength > 0) {
        let htmlBody = prev.htmlBody;
        if (committedLength > prev.committedLength) {
            const delta = tail.slice(prev.committedLength, committedLength);
            const deltaRendered = renderHtml(delta);
            const deltaInner = extractBetween(deltaRendered, openTag, closeTag);
            if (deltaInner === undefined) {
                return undefined;
            }
            htmlBody += deltaInner;
        }
        const activeChunk = tail.slice(committedLength);
        const activeRendered = renderHtml(activeChunk);
        const activeInner = extractBetween(activeRendered, openTag, closeTag);
        if (activeInner === undefined) {
            return undefined;
        }
        return {
            html: prev.htmlPrefix + htmlBody + activeInner + prev.htmlSuffix,
            nextTailCache: { ...prev, committedLength, htmlBody },
        };
    }

    const full = renderHtml(tail);
    if (!full.startsWith(openTag)) {
        return undefined;
    }
    const closeIdx = full.lastIndexOf(closeTag);
    if (closeIdx <= openTag.length || full.indexOf('</blockquote>') !== closeIdx) {
        return undefined;
    }
    const htmlSuffix = full.slice(closeIdx);
    const activeChunk = tail.slice(committedLength);
    const activeRendered = renderHtml(activeChunk);
    const activeInner = extractBetween(activeRendered, openTag, closeTag);
    if (activeInner === undefined) {
        return undefined;
    }
    const fullBody = full.slice(openTag.length, closeIdx);
    if (!fullBody.endsWith(activeInner)) {
        return undefined;
    }
    const htmlBody = fullBody.slice(0, fullBody.length - activeInner.length);
    return {
        html: full,
        nextTailCache: {
            stableLength,
            kind: 'blockquote',
            committedLength,
            htmlPrefix: openTag,
            htmlBody,
            htmlSuffix,
        },
    };
}

function renderTailIncremental(
    tail: string,
    stableLength: number,
    renderHtml: (markdown: string) => string,
    prevTailCache: TranscriptStreamingTailCache | undefined,
): { html: string; tailCache?: TranscriptStreamingTailCache } {
    if (tail.length >= 256) {
        const res = tryRenderIncrementalCodeFence(tail, stableLength, renderHtml, prevTailCache)
            ?? tryRenderIncrementalTable(tail, stableLength, renderHtml, prevTailCache)
            ?? tryRenderIncrementalList(tail, stableLength, renderHtml, prevTailCache)
            ?? tryRenderIncrementalBlockquote(tail, stableLength, renderHtml, prevTailCache);
        if (res) {
            return { html: res.html, tailCache: res.nextTailCache };
        }
    }
    return { html: renderHtml(tail), tailCache: undefined };
}

/**
 * Frozen/tail split for worker-side streaming markdown. Returns `undefined` when
 * {@link content} length and stable boundary are unchanged (noop for the DOM).
 *
 * When a {@link frozenCache} from the previous tick is supplied and the boundary advanced from that
 * exact cached position, only the *new* frozen segment is parsed and appended to the cached HTML —
 * turning the frozen-prefix render cost over a whole streamed answer from O(n²) (re-parsing the
 * entire prefix every time the boundary moves) into O(n). Large open blocks (lists, tables,
 * blockquotes, code fences) also reuse their committed sanitized HTML so only the new delta is
 * passed through `renderHtml`.
 */
export function computeTranscriptStreamingMarkdownPatch(
    content: string,
    previousStableLength: number,
    previousTotalLength: number,
    renderHtml: (markdown: string) => string,
    frozenCache?: TranscriptStreamingFrozenCache,
): TranscriptStreamingMarkdownPatch | undefined {
    const stableLength = resolveMarkdownStreamStablePrefixLength(content);
    const totalLength = content.length;
    if (totalLength === previousTotalLength && stableLength === previousStableLength) {
        return undefined;
    }
    let frozenHtml: string | undefined;
    let frozenHtmlAppend: string | undefined;
    let currentFrozenHtml = frozenCache?.stableLength === previousStableLength
        ? frozenCache.frozenHtml
        : '';
    let prevTailCache = frozenCache?.stableLength === previousStableLength
        && stableLength === previousStableLength
        ? frozenCache.tailCache
        : undefined;

    if (stableLength !== previousStableLength) {
        const canAppend = frozenCache !== undefined
            && frozenCache.stableLength === previousStableLength
            && frozenCache.stableLength <= stableLength;
        if (canAppend) {
            frozenHtmlAppend = renderHtml(content.slice(frozenCache!.stableLength, stableLength));
            frozenHtml = frozenCache!.frozenHtml + frozenHtmlAppend;
        } else {
            frozenHtml = renderHtml(content.slice(0, stableLength));
        }
        currentFrozenHtml = frozenHtml;
        prevTailCache = undefined;
    }

    const tailSource = content.slice(stableLength);
    const tailResult = renderTailIncremental(tailSource, stableLength, renderHtml, prevTailCache);
    const nextFrozenCache: TranscriptStreamingFrozenCache | undefined = (frozenHtml !== undefined || tailResult.tailCache !== undefined || frozenCache?.tailCache !== undefined)
        ? {
            stableLength,
            frozenHtml: currentFrozenHtml,
            ...(tailResult.tailCache ? { tailCache: tailResult.tailCache } : {}),
        }
        : undefined;

    return {
        stableLength,
        totalLength,
        ...(frozenHtml !== undefined ? { frozenHtml } : {}),
        ...(frozenHtmlAppend !== undefined ? { frozenHtmlAppend } : {}),
        tailHtml: tailResult.html,
        ...(nextFrozenCache !== undefined ? { nextFrozenCache } : {}),
    };
}
