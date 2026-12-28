// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, type CellValue, type ConditionalFormattingRule, ValueType, type Workbook, type Worksheet } from 'exceljs';
import { mapDrawingReferences, parseReference, printReference } from './spreadsheet-chart';
import { extrasOf } from './spreadsheet-package';
import { columnLabel, type GridRange, parseCellAddress, parseRange, rangeAddress, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';

export type SheetAxis = 'row' | 'column';
export type HighlightCondition = 'greaterThan' | 'lessThan' | 'equal' | 'containsText';

/** Edits only the person can make, from the menus. The agent's edits are `SpreadsheetEdit`. */
export type SpreadsheetUserEdit =
    /** Inserts (`count` > 0) or deletes (`count` < 0) whole rows or columns, starting at `at`. */
    | { op: 'shift'; sheet: string; axis: SheetAxis; at: number; count: number }
    /** Drag of the fill handle: `to` contains `from` and grows it in one direction. */
    | { op: 'fill'; sheet: string; from: GridRange; to: GridRange }
    | { op: 'note'; sheet: string; cell: string; text: string }
    | { op: 'highlight'; sheet: string; range: string; condition?: HighlightCondition; value?: string; fill?: string }
    | { op: 'sheet'; sheet: string; action: 'duplicate' | 'delete'; newName?: string };

type Sheet = Worksheet & {
    _merges?: Record<string, { range: string }>;
    conditionalFormattings?: { ref: string; rules: ConditionalFormattingRule[] }[];
    dataValidations?: { model: Record<string, unknown> };
    tables?: Record<string, unknown>;
};

/** A string literal, a cell or range reference with its optional sheet, or a quoted sheet name before another kind of reference. */
const REFERENCE = new RegExp('"(?:[^"]|"")*"'
    + '|(?<![\\w.$])((?:\'(?:[^\']|\'\')+\'|[A-Za-z_][\\w.]*)!)?(\\$?)([A-Z]{1,3})(\\$?)(\\d{1,7})(?::(\\$?)([A-Z]{1,3})(\\$?)(\\d{1,7}))?(?![\\w(.!])'
    + '|\'(?:[^\']|\'\')+\'!', 'gi');
const WHOLE_LINES = /(?<![\w.$])(?:\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d+:\$?\d+)(?![\w(])/i;

interface Corner { row: number; column: number; fixedRow: boolean; fixedColumn: boolean }

/** `change` returns the new corners, and a sheet name when the reference must name another one ('' for none). */
function rewrite(formula: string, change: (sheet: string | undefined, first: Corner, last: Corner | undefined) => [Corner, Corner | undefined, string?] | undefined): string {
    return formula.replace(REFERENCE, (text, prefix, c1, col1, r1, row1, c2, col2, r2, row2) => {
        const first = col1 && parseCellAddress(`${col1}${row1}`);
        const last = col2 && parseCellAddress(`${col2}${row2}`);
        if (!first || (col2 && !last)) {
            return text;
        }
        const name = prefix?.slice(0, -1);
        const sheet = name?.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name;
        const result = change(sheet, { ...first, fixedColumn: !!c1, fixedRow: !!r1 }, last ? { ...last, fixedColumn: !!c2, fixedRow: !!r2 } : undefined);
        const print = (corner: Corner): string => `${corner.fixedColumn ? '$' : ''}${columnLabel(corner.column)}${corner.fixedRow ? '$' : ''}${corner.row}`;
        const place = result?.[2] === undefined ? prefix ?? '' : result[2] && `'${result[2].replace(/'/g, "''")}'!`;
        return result ? `${place}${print(result[0])}${result[1] ? `:${print(result[1])}` : ''}` : '#REF!';
    });
}

export interface FormulaReference {
    readonly start: number;
    readonly end: number;
    readonly sheet?: string;
    readonly range: GridRange;
}

/** The cell and range references of a formula being typed, in order, with their place in the text. */
export function formulaReferences(formula: string): FormulaReference[] {
    const found: FormulaReference[] = [];
    if (!formula.startsWith('=')) {
        return found;
    }
    for (const match of formula.matchAll(REFERENCE)) {
        const range = match[3] && parseRange(match[7] ? `${match[3]}${match[5]}:${match[7]}${match[9]}` : `${match[3]}${match[5]}`);
        if (range) {
            const name = match[1]?.slice(0, -1);
            const sheet = name?.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name;
            found.push({ start: match.index, end: match.index + match[0].length, range, ...(sheet ? { sheet } : {}) });
        }
    }
    return found;
}

/** Moves the relative references of a formula, as copying it to another cell does. */
export function translateFormula(formula: string, rows: number, columns: number): string {
    const move = (corner: Corner): Corner => ({
        ...corner, row: corner.fixedRow ? corner.row : corner.row + rows, column: corner.fixedColumn ? corner.column : corner.column + columns,
    });
    const inside = (corner: Corner | undefined): boolean => !corner
        || (corner.row >= 1 && corner.column >= 1 && corner.row <= SPREADSHEET_MAX_ROWS && corner.column <= SPREADSHEET_MAX_COLUMNS);
    return rewrite(formula, (_sheet, first, last) => {
        const moved: [Corner, Corner | undefined] = [move(first), last && move(last)];
        return inside(moved[0]) && inside(moved[1]) ? moved : undefined;
    });
}

/**
 * Follows a block of cells moved by cutting and pasting: references inside it move with it, the rest stay. `owner` is the
 * sheet the formula reads its plain references from, `home` the sheet it is written on afterwards.
 */
export function relocateFormula(formula: string, owner: string, from: string, block: GridRange, rows: number, columns: number, to: string, home = owner): string {
    const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
    return rewrite(formula, (sheet, first, last) => {
        const end = last ?? first;
        const inside = same(sheet ?? owner, from) && first.row >= block.top && end.row <= block.bottom && first.column >= block.left && end.column <= block.right;
        const target = inside ? to : sheet ?? owner;
        const move = (corner: Corner): Corner => inside ? { ...corner, row: corner.row + rows, column: corner.column + columns } : corner;
        return [move(first), last && move(last), same(target, sheet ?? home) ? undefined : same(target, home) ? '' : target];
    });
}

/** Where a block ends up after a shift; undefined when all of it is deleted. */
function shiftSpan(first: number, last: number, at: number, count: number): [number, number] | undefined {
    if (count > 0) {
        return [first >= at ? first + count : first, last >= at ? last + count : last];
    }
    const end = at - count;
    const start = first < at ? first : first < end ? at : first + count;
    const stop = last < at ? last : last < end ? at - 1 : last + count;
    return start <= stop ? [start, stop] : undefined;
}

export function shiftFormula(formula: string, own: boolean, name: string, axis: SheetAxis, at: number, count: number): string {
    return rewrite(formula, (sheet, first, last) => {
        if (sheet === undefined ? !own : sheet.toLowerCase() !== name.toLowerCase()) {
            return [first, last];
        }
        const span = shiftSpan(first[axis], (last ?? first)[axis], at, count);
        return span && [{ ...first, [axis]: span[0] }, last && { ...last, [axis]: span[1] }];
    });
}

/** Rewrites references after lines changed places. `place` says where each line went; `span` is the block of lines involved. */
export function moveFormula(formula: string, own: boolean, name: string, axis: SheetAxis, span: readonly [number, number], place: (line: number) => number): string {
    return rewrite(formula, (sheet, first, last) => {
        if (sheet === undefined ? !own : sheet.toLowerCase() !== name.toLowerCase()) {
            return [first, last];
        }
        if (!last) {
            return [{ ...first, [axis]: place(first[axis]) }, undefined];
        }
        // A range over the whole block holds the same cells in another order.
        if (first[axis] <= span[0] && last[axis] >= span[1]) {
            return [first, last];
        }
        const ends = [place(first[axis]), place(last[axis])].sort((a, b) => a - b);
        return [{ ...first, [axis]: ends[0] }, { ...last, [axis]: ends[1] }];
    });
}

function shiftRange(range: GridRange, axis: SheetAxis, at: number, count: number): GridRange | undefined {
    const span = axis === 'row' ? shiftSpan(range.top, range.bottom, at, count) : shiftSpan(range.left, range.right, at, count);
    return span && (axis === 'row' ? { ...range, top: span[0], bottom: span[1] } : { ...range, left: span[0], right: span[1] });
}

export function eachFormula(book: Workbook, visit: (cell: Cell, sheet: Worksheet) => void): void {
    book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
        if (cell.type === ValueType.Formula) {
            visit(cell, sheet);
        }
    })));
}

export function clearNote(cell: Cell): void {
    (cell as unknown as { _comment?: unknown })._comment = undefined;
}

export function setNote(cell: Cell, text: string | undefined): void {
    if (text) {
        cell.note = text;
    } else {
        clearNote(cell);
    }
}

export function noteText(cell: Cell | undefined): string {
    const note = cell?.note;
    return typeof note === 'string' ? note : note?.texts?.map(part => part.text).join('') ?? '';
}

function filterText(filter: unknown): GridRange | undefined {
    return typeof filter === 'string' ? parseRange(filter) : undefined;
}

export function mergesOf(sheet: Sheet): GridRange[] {
    return Object.values(sheet._merges ?? {}).map(merge => parseRange(merge.range)).filter((box): box is GridRange => !!box);
}

/** ExcelJS moves the cells only: references, merges, notes and highlights are moved here. */
function shift(book: Workbook, sheet: Sheet, axis: SheetAxis, at: number, count: number): void {
    const limit = axis === 'row' ? SPREADSHEET_MAX_ROWS : SPREADSHEET_MAX_COLUMNS;
    if (!Number.isInteger(at) || !Number.isInteger(count) || !count || at < 1 || Math.abs(count) > 500 || at + Math.abs(count) - 1 > limit) {
        throw new Error('Invalid rows or columns.');
    }
    if (Object.keys(sheet.tables ?? {}).length) {
        throw new Error('Cannot safely move cells in a sheet with tables.');
    }
    eachFormula(book, cell => {
        if (WHOLE_LINES.test(cell.formula.replace(/"(?:[^"]|"")*"/g, ''))) {
            throw new Error('Cannot safely move cells used by whole-row or whole-column formulas.');
        }
    });
    // Shared formulas become plain ones first, because each cell's own text changes.
    eachFormula(book, (cell, owner) => {
        cell.value = { formula: shiftFormula(cell.formula, owner === sheet, sheet.name, axis, at, count), result: cell.result };
    });
    // ExcelJS moves named ranges as loose cells and can split them, so they are moved here too.
    const names = book.definedNames as unknown as { model: { name: string; ranges: string[] }[] };
    const movedNames = names.model.map(item => ({ ...item, ranges: item.ranges.map(range => shiftFormula(range, false, sheet.name, axis, at, count)).filter(range => !range.includes('#REF!')) }))
        .filter(item => item.ranges.length);
    const filter = filterText(sheet.autoFilter);
    const merges = mergesOf(sheet);
    for (const box of merges) {
        sheet.unMergeCells(rangeAddress(box));
    }
    const notes: { row: number; column: number; text: string }[] = [];
    sheet.eachRow(row => row.eachCell({ includeEmpty: true }, (cell, column) => {
        const text = noteText(cell);
        if (text) {
            notes.push({ row: row.number, column, text });
            setNote(cell, undefined);
        }
    }));
    const blank = Array.from({ length: Math.max(0, count) }, () => []);
    const removed = Math.max(0, -count);
    if (axis === 'row') {
        sheet.spliceRows(at, removed, ...blank);
    } else {
        sheet.spliceColumns(at, removed, ...blank);
    }
    names.model = movedNames;
    const movedFilter = filter && shiftRange(filter, axis, at, count);
    sheet.autoFilter = (movedFilter ? rangeAddress(movedFilter) : undefined) as Worksheet['autoFilter'];
    const validations = sheet.dataValidations;
    if (validations) {
        validations.model = Object.fromEntries(Object.entries(validations.model).flatMap(([key, rule]) => {
            const whole = key.startsWith('range:');
            const box = parseRange(whole ? key.slice(6) : key);
            const moved = box && shiftRange(box, axis, at, count);
            return moved ? [[whole ? `range:${rangeAddress(moved)}` : rangeAddress(moved), rule]] : [];
        }));
    }
    book.eachSheet(other => mapDrawingReferences(other, formula => shiftFormula(formula, false, sheet.name, axis, at, count),
        other === sheet ? (lines, index) => lines === axis ? shiftSpan(index, index, at, count)?.[0] ?? at : index : undefined));
    for (const box of merges) {
        const moved = shiftRange(box, axis, at, count);
        if (moved && (moved.top !== moved.bottom || moved.left !== moved.right)) {
            sheet.mergeCells(rangeAddress(moved));
        }
    }
    for (const note of notes) {
        const span = shiftSpan(note[axis], note[axis], at, count);
        if (span) {
            const place = { ...note, [axis]: span[0] };
            setNote(sheet.getCell(place.row, place.column), note.text);
        }
    }
    if (sheet.conditionalFormattings) {
        sheet.conditionalFormattings = sheet.conditionalFormattings.flatMap(entry => {
            const ref = entry.ref.split(' ').map(parseRange).map(box => box && shiftRange(box, axis, at, count))
                .filter((box): box is GridRange => !!box).map(rangeAddress).join(' ');
            const rules = entry.rules.map(rule => {
                const { formulae } = rule as unknown as { formulae?: unknown[] };
                return formulae ? { ...rule, formulae: formulae.map(formula => shiftFormula(String(formula), true, sheet.name, axis, at, count)) } : rule;
            }) as ConditionalFormattingRule[];
            return ref ? [{ ref, rules }] : [];
        });
    }
}

/** Points a chart's reference to another sheet name. */
export function renameReference(formula: string, from: string, to: string): string {
    const reference = parseReference(formula);
    return reference && reference.sheet.toLowerCase() === from.toLowerCase() ? printReference({ ...reference, sheet: to }) : formula;
}

function duplicate(book: Workbook, source: Sheet, name: string): void {
    const copy = book.addWorksheet(name, { properties: { ...source.properties }, views: source.views?.map(view => ({ ...view })) }) as Sheet;
    source.columns?.forEach((column, index) => {
        const target = copy.getColumn(index + 1);
        target.width = column.width;
        target.hidden = !!column.hidden;
    });
    source.eachRow({ includeEmpty: true }, row => {
        const target = copy.getRow(row.number);
        if (row.height) {
            target.height = row.height;
        }
        target.hidden = row.hidden;
        row.eachCell({ includeEmpty: true }, (cell, column) => {
            const to = target.getCell(column);
            to.style = structuredClone(cell.style);
            if (cell.type !== ValueType.Merge) {
                to.value = cell.type === ValueType.Formula ? { formula: cell.formula, result: cell.result } : structuredClone(cell.value) as CellValue;
            }
            setNote(to, noteText(cell));
        });
    });
    for (const box of mergesOf(source)) {
        copy.mergeCells(rangeAddress(box));
    }
    copy.conditionalFormattings = structuredClone(source.conditionalFormattings ?? []);
    if (copy.dataValidations && source.dataValidations) {
        copy.dataValidations.model = structuredClone(source.dataValidations.model);
    }
    Object.assign(extrasOf(copy), extrasOf(source));
    mapDrawingReferences(copy, formula => renameReference(formula, source.name, name));
}

function fill(sheet: Worksheet, from: GridRange, to: GridRange): void {
    const height = from.bottom - from.top + 1;
    const width = from.right - from.left + 1;
    if ((to.bottom - to.top + 1) * (to.right - to.left + 1) > 2000) {
        throw new Error('Too many cells to fill.');
    }
    const vertical = to.top !== from.top || to.bottom !== from.bottom;
    const length = vertical ? height : width;
    // Two or more numbers one step apart continue their series, as in Excel; anything else repeats.
    const stepOf = (line: number): number | undefined => {
        const numbers = Array.from({ length }, (_, index) => (vertical
            ? sheet.getCell(from.top + index, from.left + line) : sheet.getCell(from.top + line, from.left + index)).value);
        if (length < 2 || !numbers.every((value): value is number => typeof value === 'number')) {
            return undefined;
        }
        const step = numbers[1] - numbers[0];
        return numbers.every((value, index) => !index || Math.abs(value - numbers[index - 1] - step) < 1e-9) ? step : undefined;
    };
    const steps = Array.from({ length: vertical ? width : height }, (_, line) => stepOf(line));
    const wrap = (value: number, size: number): number => ((value % size) + size) % size;
    for (let row = to.top; row <= to.bottom; row++) {
        for (let column = to.left; column <= to.right; column++) {
            if (row >= from.top && row <= from.bottom && column >= from.left && column <= from.right) {
                continue;
            }
            const source = sheet.getCell(from.top + wrap(row - from.top, height), from.left + wrap(column - from.left, width));
            const target = sheet.getCell(row, column);
            if (source.type === ValueType.Merge || target.type === ValueType.Merge) {
                throw new Error('Cannot fill merged cells.');
            }
            const step = steps[vertical ? column - from.left : row - from.top];
            target.style = structuredClone(source.style);
            if (step !== undefined) {
                const distance = vertical ? row - Number(source.row) : column - Number(source.col);
                target.value = Number(source.value) + step * distance;
            } else if (source.type === ValueType.Formula) {
                target.value = { formula: translateFormula(source.formula, row - Number(source.row), column - Number(source.col)) };
            } else {
                target.value = structuredClone(source.value) as CellValue;
            }
        }
    }
}

/** ExcelJS drops the text of a "contains" rule on load and then writes the word "undefined": take it back from the rule's formula. */
function ruleText(rule: { text?: string; formulae?: unknown[] }): string | undefined {
    const match = /SEARCH\("((?:[^"]|"")*)"/i.exec(String(rule.formulae?.[0] ?? ''));
    return rule.text ?? match?.[1].replace(/""/g, '"');
}

export function restoreTextRules(book: Workbook): void {
    book.eachSheet(sheet => {
        for (const { rules } of (sheet as Sheet).conditionalFormattings ?? []) {
            for (const rule of rules as unknown as { type: string; text?: string; formulae?: unknown[] }[]) {
                if (rule.type === 'containsText') {
                    rule.text = ruleText(rule);
                }
            }
        }
    });
}

const HIGHLIGHT_TEXT = 'FF171A19';

function highlight(sheet: Sheet, edit: Extract<SpreadsheetUserEdit, { op: 'highlight' }>): void {
    const range = parseRange(edit.range);
    if (!range) {
        throw new Error('Invalid highlight range.');
    }
    if (!edit.condition) {
        const overlaps = (ref: string): boolean => ref.split(' ').map(parseRange).some(box => !!box
            && box.left <= range.right && box.right >= range.left && box.top <= range.bottom && box.bottom >= range.top);
        sheet.conditionalFormattings = sheet.conditionalFormattings?.filter(entry => !overlaps(entry.ref)) ?? [];
        return;
    }
    const value = edit.value?.trim() ?? '';
    const number = value !== '' && Number.isFinite(Number(value));
    if (!value || value.length > 200 || ((edit.condition === 'greaterThan' || edit.condition === 'lessThan') && !number) || !/^#[\da-f]{6}$/i.test(edit.fill ?? '')) {
        throw new Error('Invalid highlight rule.');
    }
    const argb = `FF${edit.fill!.slice(1).toUpperCase()}`;
    const style = { fill: { type: 'pattern' as const, pattern: 'solid' as const, bgColor: { argb } }, font: { color: { argb: HIGHLIGHT_TEXT } } };
    const priority = 1 + Math.max(0, ...(sheet.conditionalFormattings ?? []).flatMap(entry => entry.rules.map(rule => rule.priority ?? 0)));
    const rule = edit.condition === 'containsText'
        ? {
            type: 'containsText', operator: 'containsText', text: value, style, priority,
            formulae: [`NOT(ISERROR(SEARCH("${value.replace(/"/g, '""')}",${columnLabel(range.left)}${range.top})))`],
        }
        : { type: 'cellIs', operator: edit.condition, formulae: [number ? value : `"${value.replace(/"/g, '""')}"`], style, priority };
    sheet.addConditionalFormatting({ ref: rangeAddress(range), rules: [rule as unknown as ConditionalFormattingRule] });
}

export interface HighlightRule { readonly ref: string; readonly rule: ConditionalFormattingRule; readonly priority: number }

export function highlightRules(sheet: Worksheet): HighlightRule[] {
    return ((sheet as Sheet).conditionalFormattings ?? []).flatMap(({ ref, rules }) => rules.map(rule => ({ ref, rule, priority: rule.priority ?? 0 })));
}

/** The numbers of a rule's cells, read once per drawn sheet: scales and bars compare each cell with all of them. */
const ranges = new WeakMap<object, number[]>();

function numbersOf(sheet: Worksheet, ref: string, rule: object): number[] {
    let numbers = ranges.get(rule);
    if (!numbers) {
        numbers = [];
        for (const box of ref.split(' ').map(parseRange)) {
            for (let row = box?.top ?? 1; box && row <= Math.min(box.bottom, sheet.rowCount); row++) {
                for (let column = box.left; column <= box.right; column++) {
                    const cell = sheet.findRow(row)?.findCell(column);
                    const raw = cell?.type === ValueType.Formula ? cell.result : cell?.value;
                    if (typeof raw === 'number') {
                        numbers.push(raw);
                    }
                }
            }
        }
        numbers.sort((a, b) => a - b);
        ranges.set(rule, numbers);
    }
    return numbers;
}

interface ScalePoint { type: string; value?: number | string }

function threshold(point: ScalePoint, numbers: number[], first: boolean): number {
    const low = numbers[0];
    const high = numbers[numbers.length - 1];
    const value = Number(point.value);
    switch (point.type) {
        case 'num': return value;
        case 'percent': return low + (high - low) * value / 100;
        case 'percentile': {
            const place = (numbers.length - 1) * value / 100;
            return numbers[Math.floor(place)] + (numbers[Math.ceil(place)] - numbers[Math.floor(place)]) * (place % 1);
        }
        case 'min': case 'autoMin': return low;
        case 'max': case 'autoMax': return high;
        default: return first ? low : high;
    }
}

/** The color a color scale gives a cell, or the length (0 to 1) of its data bar. */
export function scaleOf(sheet: Worksheet, cell: Cell): { readonly fill?: string; readonly bar?: number; readonly color?: string } | undefined {
    const raw = cell.type === ValueType.Formula ? cell.result : cell.value;
    const entries = (sheet as Sheet).conditionalFormattings;
    if (typeof raw !== 'number' || !entries) {
        return undefined;
    }
    const row = Number(cell.row);
    const column = Number(cell.col);
    let result: { fill?: string; bar?: number; color?: string } | undefined;
    for (const { ref, rules } of entries) {
        for (const item of rules) {
            const rule = item as unknown as { type: string; cfvo?: ScalePoint[]; color?: { argb?: string } | { argb?: string }[] };
            if ((rule.type !== 'colorScale' && rule.type !== 'dataBar') || !rule.cfvo
                || !ref.split(' ').map(parseRange).some(box => !!box && row >= box.top && row <= box.bottom && column >= box.left && column <= box.right)) {
                continue;
            }
            const numbers = numbersOf(sheet, ref, item);
            const points = rule.cfvo.map((point, index) => threshold(point, numbers, !index));
            const colors = [rule.color ?? []].flat().map(value => value.argb?.slice(-6));
            if (rule.type === 'dataBar') {
                const low = Math.min(0, points[0]);
                const share = (raw - low) / ((points[points.length - 1] - low) || 1);
                result = { ...result, bar: Math.max(0, Math.min(1, share)), color: colors[0] ?? '638EC6' };
                continue;
            }
            const index = Math.max(1, points.findIndex((point, at) => at > 0 && raw <= point) < 0 ? points.length - 1 : points.findIndex((point, at) => at > 0 && raw <= point));
            const share = Math.max(0, Math.min(1, (raw - points[index - 1]) / ((points[index] - points[index - 1]) || 1)));
            const [from, to] = [colors[index - 1], colors[index]];
            if (from && to) {
                const mix = [0, 2, 4].map(at => Math.round(parseInt(from.slice(at, at + 2), 16) * (1 - share) + parseInt(to.slice(at, at + 2), 16) * share).toString(16).padStart(2, '0')).join('');
                result = { ...result, fill: mix };
            }
        }
    }
    return result;
}

/** The fill and text color the sheet's simple rules give a cell. Rules the viewer does not know stay in the file and are not drawn. */
export function highlightOf(sheet: Worksheet, cell: Cell): { readonly fill?: string; readonly color?: string } | undefined {
    const row = Number(cell.row);
    const column = Number(cell.col);
    const raw = cell.type === ValueType.Formula ? cell.result : cell.value;
    for (const { ref, rules } of (sheet as Sheet).conditionalFormattings ?? []) {
        if (!ref.split(' ').map(parseRange).some(box => !!box && row >= box.top && row <= box.bottom && column >= box.left && column <= box.right)) {
            continue;
        }
        for (const item of rules) {
            const rule = item as unknown as { type: string; operator?: string; text?: string; formulae?: unknown[]; style?: Partial<Cell['style']> };
            const operand = String(rule.formulae?.[0] ?? '');
            const literal = /^".*"$/s.test(operand) ? operand.slice(1, -1).replace(/""/g, '"') : undefined;
            const wanted = literal === undefined && operand.trim() !== '' ? Number(operand) : NaN;
            const search = rule.type === 'containsText' ? ruleText(rule)?.toLowerCase() : undefined;
            const matches = rule.type === 'containsText' ? !!search && cell.text.toLowerCase().includes(search)
                : rule.type !== 'cellIs' ? false
                    : literal !== undefined ? rule.operator === 'equal' && String(raw ?? '').toLowerCase() === literal.toLowerCase()
                        : typeof raw === 'number' && (rule.operator === 'greaterThan' ? raw > wanted : rule.operator === 'lessThan' ? raw < wanted
                            : rule.operator === 'equal' && raw === wanted);
            if (matches) {
                const paint = rule.style?.fill?.type === 'pattern' ? rule.style.fill.bgColor?.argb ?? rule.style.fill.fgColor?.argb : undefined;
                return { fill: paint, color: rule.style?.font?.color?.argb };
            }
        }
    }
    return undefined;
}

export function applyUserEdit(book: Workbook, edit: SpreadsheetUserEdit): void {
    const sheet = book.getWorksheet(edit.sheet) as Sheet | undefined;
    if (!sheet || sheet.state !== 'visible') {
        throw new Error('No such visible worksheet.');
    }
    switch (edit.op) {
        case 'shift': return shift(book, sheet, edit.axis, edit.at, edit.count);
        case 'fill': return fill(sheet, edit.from, edit.to);
        case 'highlight': return highlight(sheet, edit);
        case 'note': {
            const cell = sheet.getCell(edit.cell);
            return setNote(cell, edit.text.trim().slice(0, 4000));
        }
        case 'sheet': {
            if (edit.action === 'duplicate') {
                return duplicate(book, sheet, edit.newName!);
            }
            if (book.worksheets.filter(item => item.state === 'visible').length < 2) {
                throw new Error('A workbook needs one visible sheet.');
            }
            eachFormula(book, (cell, owner) => {
                if (owner !== sheet && cell.formula.toLowerCase().replace(/''/g, "'").includes(sheet.name.toLowerCase())) {
                    throw new Error('Another sheet uses this one in a formula.');
                }
            });
            return book.removeWorksheet(sheet.id);
        }
    }
}
