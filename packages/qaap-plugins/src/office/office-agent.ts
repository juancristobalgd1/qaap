// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { QAAP_AGENT_STAGE_HELPER } from '@theia/qaap-adapters/lib/common/qaap-browser-agent-scripts';
import {
    type QaapAgentOfficeGotoRequest,
    QAAP_AGENT_OFFICE_READ_MAX_CHARS,
    parseQaapOfficeFindRequest,
    parseQaapOfficeGotoRequest,
    parseQaapOfficeReadRequest,
    parseQaapOfficeStateRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import type { OfficeDocument, OfficeMatch } from './viewer';

/** Rectangle in viewport coordinates of the viewer document. */
export interface OfficeAgentRect {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

/** What a viewer adapter reports about its current view. */
export interface OfficeAgentLocation {
    readonly page?: number;
    readonly slide?: number;
    readonly sheet?: string;
    readonly cell?: string;
    readonly label: string;
}

/** A read request, parsed from `office_read`'s range. `undefined` means the current view. */
export type OfficeAgentReadRange =
    | { readonly kind: 'pages'; readonly from: number; readonly to: number }
    | { readonly kind: 'slide'; readonly slide: number }
    | { readonly kind: 'cells'; readonly sheet?: string; readonly first: string; readonly last: string };

export interface OfficeAgentRead {
    readonly cells?: readonly import('@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit').SpreadsheetDetail[];
    readonly text?: string;
    readonly tsv?: string;
    readonly truncated: boolean;
}

/**
 * Per-format adapter behind the agent operations. Each viewer implements the parts its format has: pages (PDF, DOCX),
 * slides (PPTX) or sheets with cells (XLSX). Find goes through the viewer's own `find`, so every format searches alike.
 */
export interface OfficeAgentAdapter {
    location(): OfficeAgentLocation | undefined;
    counts(): { readonly pages?: number; readonly slides?: number; readonly sheets?: number; readonly editable?: boolean };
    read(range: OfficeAgentReadRange | undefined): Promise<OfficeAgentRead>;
    /** Moves the view there and returns the destination's rectangle for the cursor. */
    goto(target: QaapAgentOfficeGotoRequest): Promise<OfficeAgentRect | undefined>;
    /** Rectangle of the current view's content (page, slide or grid), for the read cursor. */
    viewRect(): OfficeAgentRect | undefined;
    /** Rectangle of the current find match, when one is shown. */
    matchRect(): OfficeAgentRect | undefined;
    selection?(): { readonly label: string; readonly text: string } | undefined;
}

const CELL_REFERENCE = /^[A-Za-z]{1,3}[0-9]{1,7}$/;

/** Reads an agent read range (`page 3`, `pages 2-4`, `slide 5`, `Sheet1!A1:D20`). */
export function parseOfficeAgentReadRange(range: string | undefined): { ok: true; value: OfficeAgentReadRange | undefined } | { ok: false; error: string } {
    if (range === undefined) {
        return { ok: true, value: undefined };
    }
    const page = /^page\s+(\d{1,6})$/i.exec(range);
    if (page) {
        return { ok: true, value: { kind: 'pages', from: Number(page[1]), to: Number(page[1]) } };
    }
    const pages = /^pages\s+(\d{1,6})\s*-\s*(\d{1,6})$/i.exec(range);
    if (pages) {
        const from = Number(pages[1]);
        const to = Number(pages[2]);
        return from <= to ? { ok: true, value: { kind: 'pages', from, to } } : { ok: false, error: 'The page range must go from a lower to a higher page.' };
    }
    const slide = /^slide\s+(\d{1,6})$/i.exec(range);
    if (slide) {
        return { ok: true, value: { kind: 'slide', slide: Number(slide[1]) } };
    }
    const cells = /^(?:(.+)!)?([A-Za-z]{1,3}\d{1,7})(?::([A-Za-z]{1,3}\d{1,7}))?$/.exec(range);
    if (cells && CELL_REFERENCE.test(cells[2])) {
        const sheet = cells[1]?.replace(/^'(.*)'$/, '$1');
        return { ok: true, value: { kind: 'cells', ...(sheet ? { sheet } : {}), first: cells[2].toUpperCase(), last: (cells[3] ?? cells[2]).toUpperCase() } };
    }
    return { ok: false, error: 'range must be "page 3", "pages 2-4", "slide 5" or a cell range such as "Sheet1!A1:D20".' };
}

/** Column letters and row number of an A1-style cell (`B20` is column 2, row 20). */
export function officeAgentCellPosition(reference: string): { readonly row: number; readonly column: number } {
    const match = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(reference);
    if (!match) {
        throw new Error(`"${reference}" is not a cell.`);
    }
    let column = 0;
    for (const letter of match[1].toUpperCase()) {
        column = column * 26 + (letter.charCodeAt(0) - 64);
    }
    return { row: Number(match[2]), column };
}

/** The A1-style reference of a row and column (1-based). */
export function officeAgentCellReference(row: number, column: number): string {
    let letters = '';
    let rest = column;
    while (rest > 0) {
        const remainder = (rest - 1) % 26;
        letters = String.fromCharCode(65 + remainder) + letters;
        rest = Math.floor((rest - 1) / 26);
    }
    return `${letters}${row}`;
}

export function officeAgentRect(element: Element): OfficeAgentRect {
    const box = element.getBoundingClientRect();
    return { left: box.left, top: box.top, width: box.width, height: box.height };
}

/**
 * Reads whole pages (or slides) in order, stops at the text cap and reports the cut. `textOf` returns one unit's text;
 * units are labelled so the agent can tell them apart.
 */
export async function readOfficeUnits(
    unitName: string,
    numbers: readonly number[],
    textOf: (number: number) => Promise<string>,
): Promise<OfficeAgentRead> {
    const parts: string[] = [];
    let length = 0;
    for (const number of numbers) {
        const part = `${unitName} ${number}:\n${(await textOf(number)).trim()}`;
        if (length + part.length > QAAP_AGENT_OFFICE_READ_MAX_CHARS) {
            parts.push(part.slice(0, Math.max(0, QAAP_AGENT_OFFICE_READ_MAX_CHARS - length)));
            return { text: parts.join('\n\n'), truncated: true };
        }
        parts.push(part);
        length += part.length + 2;
    }
    return { text: parts.join('\n\n'), truncated: false };
}

/** Numbers from `from` to `to` inclusive, checked against the document's count. */
export function officeAgentNumbers(from: number, to: number, count: number, unit: string): number[] {
    if (from < 1 || to > count || from > to) {
        throw new Error(`There is no ${unit} ${from === to ? from : `${from}-${to}`} (the document has ${count}).`);
    }
    const numbers: number[] = [];
    for (let number = from; number <= to; number++) {
        numbers.push(number);
    }
    return numbers;
}

// ---------------------------------------------------------------------------------------------
// Agent cursor and glow: the browser's own stage helper, evaluated in the viewer document.
// ---------------------------------------------------------------------------------------------

export interface OfficeAgentStage {
    setBorder(active: boolean, holdMs?: number): void;
    moveAndAct(options: { x: number; y: number; rect?: OfficeAgentRect; press?: boolean; label?: string }): Promise<void>;
}

/** Glow hold after the last command, the same as the browser's and the host's auto-clear. */
export const OFFICE_AGENT_AURA_HOLD_MS = 2600;

let stage: OfficeAgentStage | undefined;
let stageFailed = false;

/**
 * The browser's agent stage (glow rings and animated cursor), created once in this document. The helper ships as the
 * same source string the browser injects, so the cursor is one implementation, not a copy. Inline script is allowed by
 * the viewer's CSP; when it is not, the agent still works and the host's frame glow still shows.
 */
export function officeAgentStage(): OfficeAgentStage | undefined {
    if (stage || stageFailed) {
        return stage;
    }
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return undefined;
    }
    try {
        const script = document.createElement('script');
        script.textContent = `${QAAP_AGENT_STAGE_HELPER}\nwindow.__qaapOfficeAgentStage = ensureQaapAgentStage();`;
        (document.head ?? document.documentElement).append(script);
        script.remove();
        const created = (window as unknown as { __qaapOfficeAgentStage?: OfficeAgentStage }).__qaapOfficeAgentStage;
        stage = created ?? undefined;
    } catch {
        stage = undefined;
    }
    stageFailed = stage === undefined;
    return stage;
}

/** The part of a rectangle that is on screen, as the point the cursor aims at; the viewport centre when none is visible. */
export function officeAgentVisiblePoint(rect: OfficeAgentRect | undefined): { readonly x: number; readonly y: number } {
    const width = window.innerWidth || 800;
    const height = window.innerHeight || 600;
    if (!rect) {
        return { x: width / 2, y: height / 2 };
    }
    const left = Math.max(rect.left, 0);
    const right = Math.min(rect.left + rect.width, width);
    const top = Math.max(rect.top, 0);
    const bottom = Math.min(rect.top + rect.height, height);
    if (right <= left || bottom <= top) {
        return { x: width / 2, y: height / 2 };
    }
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

/** Glides the cursor to `rect` (clamped to the screen), optionally with the click ripple. Never throws into the caller. */
export async function officeAgentGlide(rect: OfficeAgentRect | undefined, press: boolean, label: string | undefined): Promise<void> {
    const agent = officeAgentStage();
    if (!agent) {
        return;
    }
    const point = officeAgentVisiblePoint(rect);
    await agent.moveAndAct({ x: point.x, y: point.y, ...(rect ? { rect } : {}), press, label: label ?? 'Agent' }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Find: one search per query; `next` steps through the matches of the last query.
// ---------------------------------------------------------------------------------------------

interface FindState {
    readonly query: string;
    readonly matches: readonly OfficeMatch[];
    index: number;
}

let findState: FindState | undefined;

/** Forgets the last search, for a new document. */
export function resetOfficeAgentFind(): void {
    findState = undefined;
}

// ---------------------------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------------------------

/** The body a viewer returns for an operation; the host adds `app` and `file`, the endpoint checks the rest. */
export type OfficeAgentBody = Readonly<Record<string, unknown>>;

function locationBody(view: OfficeDocument): Record<string, unknown> {
    const location = view.agent?.location();
    return { ...(location ? { location } : {}), ...(view.agent ? view.agent.counts() : {}) };
}

/**
 * Runs one agent operation on the open document and returns its body. Arguments are validated with the shared parsers
 * first, so the viewer refuses what the backend would also refuse. Throws for anything it cannot do.
 */
export async function runOfficeAgentOp(
    view: OfficeDocument | undefined,
    op: 'state' | 'read' | 'goto' | 'find' | 'load',
    args: Readonly<Record<string, unknown>>,
    label: string | undefined,
): Promise<OfficeAgentBody> {
    if (!view?.agent) {
        throw new Error('No document is open in the viewer.');
    }
    const agent = view.agent;
    if (op === 'state') {
        const parsed = parseQaapOfficeStateRequest(args);
        if (!parsed.ok) {
            throw new Error(parsed.error);
        }
        const selection = agent.selection?.();
        await officeAgentGlide(agent.viewRect(), false, label);
        return { ...locationBody(view), ...(selection ? { selection } : {}) };
    }
    if (op === 'read') {
        const parsed = parseQaapOfficeReadRequest(args);
        if (!parsed.ok) {
            throw new Error(parsed.error);
        }
        const range = parseOfficeAgentReadRange(parsed.value.range);
        if (!range.ok) {
            throw new Error(range.error);
        }
        const read = await agent.read(range.value);
        await officeAgentGlide(agent.viewRect(), false, label);
        return { ...(read.cells ? { cells: read.cells } : {}), ...(read.text !== undefined ? { text: read.text } : {}), ...(read.tsv !== undefined ? { tsv: read.tsv } : {}),
            truncated: read.truncated, ...locationBody(view) };
    }
    if (op === 'goto') {
        const parsed = parseQaapOfficeGotoRequest(args);
        if (!parsed.ok) {
            throw new Error(parsed.error);
        }
        const rect = await agent.goto(parsed.value);
        await officeAgentGlide(rect, true, label);
        const location = agent.location();
        if (!location) {
            throw new Error('The viewer has no location to report.');
        }
        return { location };
    }
    if (op === 'find') {
        const parsed = parseQaapOfficeFindRequest(args);
        if (!parsed.ok) {
            throw new Error(parsed.error);
        }
        if (!view.find) {
            throw new Error('Search is not available for this document.');
        }
        const query = parsed.value.query.toLowerCase();
        if (!findState || findState.query !== query) {
            findState = { query, matches: await view.find(query, new AbortController().signal), index: -1 };
        }
        const { matches } = findState;
        if (!matches.length) {
            return { matches: 0, ...(agent.location() ? { location: agent.location() } : {}) };
        }
        findState.index = parsed.value.next && findState.index >= 0 ? (findState.index + 1) % matches.length : 0;
        await matches[findState.index](new AbortController().signal);
        await officeAgentGlide(agent.matchRect(), false, label);
        const location = agent.location();
        return {
            matches: matches.length,
            current: findState.index + 1,
            ...(location ? { location } : {}),
        };
    }
    throw new Error(`Unknown office operation ${op}.`);
}

/** Sets the glow of the viewer (rings), held for `holdMs` after the last command. */
export function setOfficeAgentAura(active: boolean, holdMs: number | undefined): void {
    officeAgentStage()?.setBorder(active, holdMs ?? OFFICE_AGENT_AURA_HOLD_MS);
}
