// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Border, type BorderStyle, type Cell, type CellValue, type ConditionalFormattingRule, type DataValidation, ValueType, type Workbook, type Worksheet } from 'exceljs';
import type { SpreadsheetValue } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { addChart, changeDrawing, CHART_COLORS, type ChartKind, type ChartSeries, type DrawingAnchor, mapDrawingReferences, setSparkline } from './spreadsheet-chart';
import { cellAddress, type GridRange, parseRange, rangeAddress, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';
import { clearNote, eachFormula, highlightRules, mergesOf, moveFormula, noteText, setNote, translateFormula } from './spreadsheet-structure';
import { typedValue } from './spreadsheet-typing';

export type BorderSide = 'all' | 'inner' | 'horizontal' | 'vertical' | 'outer' | 'left' | 'top' | 'right' | 'bottom' | 'none';
export type SummaryMeasure = 'sum' | 'count' | 'average';

export type SpreadsheetDataEdit =
    | { op: 'size'; sheet: string; axis: 'row' | 'column'; first: number; last: number; pixels: number }
    /** Moves whole rows or columns one place back (-1) or forward (1). */
    | { op: 'move'; sheet: string; axis: 'row' | 'column'; first: number; last: number; by: -1 | 1 }
    | { op: 'hide'; sheet: string; axis: 'row' | 'column'; first: number; last: number; hidden: boolean }
    | { op: 'group'; sheet: string; axis: 'row' | 'column'; first: number; last: number; on: boolean }
    | { op: 'merge'; sheet: string; range: string; on: boolean }
    | { op: 'border'; sheet: string; range: string; side: BorderSide; color: string; style: BorderStyle }
    | { op: 'erase'; sheet: string; range: string; what: 'values' | 'format' | 'notes' | 'all' }
    | { op: 'choice'; sheet: string; range: string; kind: 'checkbox' | 'list' | 'none'; options?: readonly string[] }
    | { op: 'scale'; sheet: string; range: string; kind: 'colors' | 'bars'; colors: readonly string[]; progress?: boolean }
    | { op: 'unrule'; sheet: string; index: number }
    | { op: 'sparkline'; sheet: string; cell: string; range?: string; column?: boolean }
    | { op: 'link'; sheet: string; cell: string; text: string; url: string }
    | { op: 'sort'; sheet: string; range: string; column: number; descending: boolean }
    | { op: 'filter'; sheet: string; range?: string }
    | { op: 'filter-rows'; sheet: string; hidden: readonly number[] }
    | { op: 'freeze'; sheet: string; rows: number; columns: number }
    | { op: 'gridlines'; sheet: string; show: boolean }
    | { op: 'protect'; sheet: string; on: boolean; range?: string }
    | { op: 'name'; sheet: string; range: string; name: string; remove?: boolean }
    | { op: 'state'; sheet: string; visible: boolean }
    /** Adds a sheet with these rows, or replaces the rows of a connected sheet. `source` connects it to a file of the project. */
    | { op: 'import'; sheet: string; values: readonly (readonly SpreadsheetValue[])[]; source?: string }
    | { op: 'summary'; sheet: string; range: string; group: number; value: number; measure: SummaryMeasure; newName: string; total: string }
    | { op: 'chart'; sheet: string; range: string; kind: ChartKind; title?: string; anchor: DrawingAnchor }
    | { op: 'drawing'; sheet: string; index: number; anchor?: DrawingAnchor };

export type Sheet = Worksheet & {
    conditionalFormattings?: { ref: string; rules: ConditionalFormattingRule[] }[];
    dataValidations?: { model: Record<string, DataValidation> };
    sheetProtection?: { sheet?: boolean; hashValue?: string; password?: string } | null;
};

const MAX_CELLS = 50000;
/** The note of cell A1 says which file a sheet is connected to, so it is kept in the workbook and seen in Excel too. */
const CONNECTED = 'Connected to project file: ';
export const CHECKBOX_LIST = '"TRUE,FALSE"';

function area(text: string | undefined): GridRange {
    const range = text && parseRange(text);
    if (!range || (range.bottom - range.top + 1) * (range.right - range.left + 1) > MAX_CELLS) {
        throw new Error('Invalid range.');
    }
    return range;
}

function each(sheet: Worksheet, range: GridRange, visit: (cell: Cell) => void): void {
    for (let row = range.top; row <= range.bottom; row++) {
        for (let column = range.left; column <= range.right; column++) {
            visit(sheet.getCell(row, column));
        }
    }
}

export function plainValue(cell: Cell | undefined): unknown {
    const raw = cell?.type === ValueType.Formula ? cell.result : cell?.value;
    return raw === undefined || raw === null ? null : raw instanceof Date || typeof raw !== 'object' ? raw : 'error' in raw ? null : cell!.text;
}

/** The list a cell offers: typed options, or the values of a range. */
export function choicesOf(sheet: Worksheet, cell: string): { readonly checkbox: boolean; readonly options: readonly string[] } | undefined {
    const rule = validationOf(sheet, cell);
    if (rule?.type !== 'list') {
        return undefined;
    }
    const source = String(rule.formulae?.[0] ?? '');
    if (source.toUpperCase() === CHECKBOX_LIST) {
        return { checkbox: true, options: [] };
    }
    if (/^".*"$/s.test(source)) {
        return { checkbox: false, options: source.slice(1, -1).replace(/""/g, '"').split(',').map(option => option.trim()) };
    }
    const match = /^=?(?:'((?:[^']|'')+)'!|([^'!]+)!)?(\$?[A-Z]+\$?\d+(?::\$?[A-Z]+\$?\d+)?)$/i.exec(source);
    const range = match && parseRange(match[3].replace(/\$/g, ''));
    const owner = match && (match[1] || match[2]) ? sheet.workbook.getWorksheet(match[1]?.replace(/''/g, "'") ?? match[2]) : sheet;
    const options: string[] = [];
    if (range && owner) {
        for (let row = range.top; row <= Math.min(range.bottom, range.top + 499); row++) {
            for (let column = range.left; column <= range.right; column++) {
                const text = owner.findRow(row)?.findCell(column)?.text;
                if (text) {
                    options.push(text);
                }
            }
        }
    }
    return { checkbox: false, options };
}

export function validationOf(sheet: Worksheet, address: string): DataValidation | undefined {
    const model = (sheet as Sheet).dataValidations?.model;
    if (!model) {
        return undefined;
    }
    if (model[address]) {
        return model[address];
    }
    const cell = parseRange(address);
    const key = cell && Object.keys(model).find(item => item.startsWith('range:') && contains(parseRange(item.slice(6)), cell));
    return key ? model[key] : undefined;
}

function contains(range: GridRange | undefined, cell: GridRange): boolean {
    return !!range && cell.top >= range.top && cell.top <= range.bottom && cell.left >= range.left && cell.left <= range.right;
}

export function isProtected(sheet: Worksheet): boolean {
    const protection = (sheet as Sheet).sheetProtection;
    return !!protection && protection.sheet !== false;
}

/** Whether a sheet is protected with a password, which only its owner can take off. */
export function hasPassword(sheet: Worksheet): boolean {
    const protection = (sheet as Sheet).sheetProtection;
    return !!protection && !!(protection.hashValue || protection.password);
}

const MAX_LINES = 2000;

function move(book: Workbook, sheet: Sheet, { axis, first, last, by }: Extract<SpreadsheetDataEdit, { op: 'move' }>): void {
    const span: [number, number] = by < 0 ? [first - 1, last] : [first, last + 1];
    if (span[0] < 1 || last < first || last - first >= MAX_LINES || span[1] > (axis === 'row' ? SPREADSHEET_MAX_ROWS : SPREADSHEET_MAX_COLUMNS)) {
        throw new Error('These lines cannot move further.');
    }
    const size = last - first + 1;
    const place = (line: number): number => line >= first && line <= last ? line + by : line >= span[0] && line <= span[1] ? line - by * size : line;
    const across = axis === 'row' ? sheet.columnCount : sheet.rowCount;
    const ends = (range: GridRange): [number, number] => axis === 'row' ? [range.top, range.bottom] : [range.left, range.right];
    const merges = mergesOf(sheet).filter(range => ends(range)[1] >= span[0] && ends(range)[0] <= span[1]);
    if (merges.some(range => ends(range)[0] !== ends(range)[1])) {
        throw new Error('Cannot move lines that cross merged cells.');
    }
    merges.forEach(range => sheet.unMergeCells(rangeAddress(range)));
    eachFormula(book, (cell, owner) => {
        cell.value = { formula: moveFormula(cell.formula, owner === sheet, sheet.name, axis, span, place), result: cell.result };
    });
    const names = book.definedNames as unknown as { model: { name: string; ranges: string[] }[] };
    names.model = names.model.map(item => ({ ...item, ranges: item.ranges.map(range => moveFormula(range, false, sheet.name, axis, span, place)) }));
    book.eachSheet(other => mapDrawingReferences(other, formula => moveFormula(formula, false, sheet.name, axis, span, place)));
    const model = sheet.dataValidations?.model;
    const at = (line: number, index: number): Cell => axis === 'row' ? sheet.getCell(line, index) : sheet.getCell(index, line);
    const lines = Array.from({ length: span[1] - span[0] + 1 }, (_, index) => {
        const line = span[0] + index;
        const properties = axis === 'row' ? sheet.getRow(line) : sheet.getColumn(line);
        return {
            line, hidden: !!properties.hidden, outline: properties.outlineLevel, size: axis === 'row' ? sheet.getRow(line).height : sheet.getColumn(line).width,
            cells: Array.from({ length: across }, (__, other) => {
                const cell = at(line, other + 1);
                const rule = model?.[cell.address];
                if (rule) {
                    delete model![cell.address];
                }
                return { value: cell.type === ValueType.Formula ? { formula: cell.formula, result: cell.result } : structuredClone(cell.value) as CellValue, style: structuredClone(cell.style), note: noteText(cell), rule };
            }),
        };
    });
    for (const { line, hidden, outline, size: length, cells } of lines) {
        const target = place(line);
        const properties = axis === 'row' ? sheet.getRow(target) : sheet.getColumn(target);
        properties.hidden = hidden;
        properties.outlineLevel = outline;
        if (axis === 'row') {
            sheet.getRow(target).height = length as number;
        } else {
            sheet.getColumn(target).width = length;
        }
        cells.forEach((content, index) => {
            const cell = at(target, index + 1);
            cell.value = content.value as CellValue;
            cell.style = content.style;
            setNote(cell, content.note);
            if (content.rule && model) {
                model[cell.address] = content.rule;
            }
        });
    }
    for (const range of merges) {
        const line = place(ends(range)[0]);
        sheet.mergeCells(rangeAddress(axis === 'row' ? { ...range, top: line, bottom: line } : { ...range, left: line, right: line }));
    }
}

/** Runs of grouped rows or columns, for the buttons that fold them. */
export function lineGroups(sheet: Worksheet, axis: 'row' | 'column'): { readonly first: number; readonly last: number; readonly folded: boolean }[] {
    const count = axis === 'row' ? sheet.rowCount : sheet.columns?.length ?? 0;
    const groups: { first: number; last: number; folded: boolean }[] = [];
    let first: number | undefined;
    for (let line = 1; line <= count + 1; line++) {
        const properties = line > count ? undefined : axis === 'row' ? sheet.findRow(line) : sheet.columns[line - 1];
        if (properties?.outlineLevel) {
            first ??= line;
        } else if (first !== undefined) {
            groups.push({ first, last: line - 1, folded: !!(axis === 'row' ? sheet.findRow(first) : sheet.columns[first - 1])?.hidden });
            first = undefined;
        }
    }
    return groups;
}

function border(sheet: Worksheet, edit: Extract<SpreadsheetDataEdit, { op: 'border' }>): void {
    const range = area(edit.range);
    if (!/^#[\da-f]{6}$/i.test(edit.color)) {
        throw new Error('Invalid border color.');
    }
    const line: Partial<Border> = { style: edit.style, color: { argb: `FF${edit.color.slice(1).toUpperCase()}` } };
    const { side } = edit;
    each(sheet, range, cell => {
        const row = Number(cell.row);
        const column = Number(cell.col);
        const at = { top: row === range.top, bottom: row === range.bottom, left: column === range.left, right: column === range.right };
        const draws = (edge: 'top' | 'right' | 'bottom' | 'left'): boolean => {
            const across = edge === 'top' || edge === 'bottom';
            return side === 'all' || (side === 'outer' && at[edge]) || (side === edge && at[edge])
                || (!at[edge] && (side === 'inner' || side === (across ? 'horizontal' : 'vertical')));
        };
        cell.border = side === 'none' ? {} : {
            ...cell.border, ...(draws('top') ? { top: line } : {}), ...(draws('right') ? { right: line } : {}),
            ...(draws('bottom') ? { bottom: line } : {}), ...(draws('left') ? { left: line } : {}),
        };
    });
}

function choice(sheet: Sheet, edit: Extract<SpreadsheetDataEdit, { op: 'choice' }>): void {
    const range = area(edit.range);
    const options = edit.options?.map(option => option.trim()).filter(Boolean) ?? [];
    // Excel keeps typed options in one text of at most 255 characters, separated by commas.
    const list = edit.kind === 'checkbox' ? CHECKBOX_LIST : `"${options.join(',').replace(/"/g, '""')}"`;
    if (edit.kind === 'list' && (!options.length || options.some(option => option.includes(',')) || list.length > 257)) {
        throw new Error('A list takes options without commas, up to 255 characters in total.');
    }
    each(sheet, range, cell => {
        const model = sheet.dataValidations!.model;
        const covering = Object.keys(model).find(key => key.startsWith('range:') && contains(parseRange(key.slice(6)), parseRange(cell.address)!));
        if (covering) {
            throw new Error('These cells share a rule with a larger range.');
        }
        if (edit.kind === 'none') {
            delete model[cell.address];
            return;
        }
        cell.dataValidation = { type: 'list', allowBlank: true, showErrorMessage: true, formulae: [list] };
        if (edit.kind === 'checkbox' && cell.type !== ValueType.Formula && cell.type !== ValueType.Merge && typeof cell.value !== 'boolean') {
            cell.value = false;
        }
    });
}

function erase(sheet: Sheet, edit: Extract<SpreadsheetDataEdit, { op: 'erase' }>): void {
    each(sheet, area(edit.range), cell => {
        if (edit.what === 'values' || edit.what === 'all') {
            if (cell.type !== ValueType.Merge) {
                cell.value = null;
            }
        }
        if (edit.what === 'format' || edit.what === 'all') {
            cell.style = {};
        }
        if (edit.what === 'notes' || edit.what === 'all') {
            clearNote(cell);
        }
        if (edit.what === 'all') {
            delete sheet.dataValidations!.model[cell.address];
        }
    });
}

/** Text first row over numbers, or over any different kind of value: a header that must stay on top. */
export function hasHeader(sheet: Worksheet, range: GridRange): boolean {
    if (range.top === range.bottom) {
        return false;
    }
    for (let column = range.left; column <= range.right; column++) {
        const first = plainValue(sheet.findRow(range.top)?.findCell(column));
        const next = plainValue(sheet.findRow(range.top + 1)?.findCell(column));
        if (typeof first === 'string' && next !== null && typeof next !== 'string') {
            return true;
        }
        if (typeof first === 'number') {
            return false;
        }
    }
    return !!sheet.findRow(range.top)?.findCell(range.left)?.font?.bold && !sheet.findRow(range.top + 1)?.findCell(range.left)?.font?.bold;
}

/** The filled block around a cell, as Excel's current region. */
export function regionAround(sheet: Worksheet, start: GridRange): GridRange {
    const filled = (top: number, left: number, bottom: number, right: number): boolean => {
        for (let row = Math.max(1, top); row <= Math.min(bottom, sheet.rowCount); row++) {
            for (let column = Math.max(1, left); column <= right; column++) {
                if (plainValue(sheet.findRow(row)?.findCell(column)) !== null) {
                    return true;
                }
            }
        }
        return false;
    };
    let { top, left, bottom, right } = start;
    for (let grown = true; grown;) {
        grown = false;
        if (top > 1 && filled(top - 1, left - 1, top - 1, right + 1)) { top--; grown = true; }
        if (filled(bottom + 1, left - 1, bottom + 1, right + 1)) { bottom++; grown = true; }
        if (left > 1 && filled(top - 1, left - 1, bottom + 1, left - 1)) { left--; grown = true; }
        if (filled(top - 1, right + 1, bottom + 1, right + 1)) { right++; grown = true; }
    }
    // A title alone over the table is not part of it.
    const count = (row: number): number => Array.from({ length: right - left + 1 }, (_, index) => plainValue(sheet.findRow(row)?.findCell(left + index))).filter(value => value !== null).length;
    while (top < start.top && right > left && count(top) === 1 && count(top + 1) !== 1) {
        top++;
    }
    return { top, left, bottom, right };
}

function sort(sheet: Sheet, edit: Extract<SpreadsheetDataEdit, { op: 'sort' }>): void {
    const range = area(edit.range);
    const first = range.top + (hasHeader(sheet, range) ? 1 : 0);
    each(sheet, range, cell => {
        if (cell.isMerged) {
            throw new Error('Cannot sort merged cells.');
        }
    });
    const model = sheet.dataValidations?.model;
    const rows = Array.from({ length: range.bottom - first + 1 }, (_, index) => {
        const row = first + index;
        return {
            row, key: plainValue(sheet.findRow(row)?.findCell(edit.column)),
            cells: Array.from({ length: range.right - range.left + 1 }, (__, column) => {
                const cell = sheet.getCell(row, range.left + column);
                return { formula: cell.type === ValueType.Formula ? cell.formula : undefined, value: structuredClone(cell.value) as CellValue, style: structuredClone(cell.style),
                    note: noteText(cell), rule: model?.[cell.address] };
            }),
        };
    });
    const rank = (value: unknown): number => value === null ? 3 : typeof value === 'string' ? 1 : typeof value === 'boolean' ? 2 : 0;
    const compare = (a: unknown, b: unknown): number => {
        if (rank(a) !== rank(b)) {
            return a === null ? 1 : b === null ? -1 : (rank(a) - rank(b)) * (edit.descending ? -1 : 1);
        }
        const order = typeof a === 'string' ? a.localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }) : Number(a) - Number(b);
        return edit.descending ? -order : order;
    };
    rows.sort((a, b) => compare(a.key, b.key));
    rows.forEach((source, index) => source.cells.forEach((content, column) => {
        const cell = sheet.getCell(first + index, range.left + column);
        cell.value = content.formula === undefined ? content.value : { formula: translateFormula(content.formula, first + index - source.row, 0) };
        cell.style = content.style;
        setNote(cell, content.note);
        // A rule shared by a larger range covers every row already; only a cell's own rule travels with it.
        if (model && content.rule) {
            model[cell.address] = content.rule;
        } else if (model) {
            delete model[cell.address];
        }
    }));
}

function summary(book: Workbook, sheet: Worksheet, edit: Extract<SpreadsheetDataEdit, { op: 'summary' }>): void {
    const range = area(edit.range);
    const quoted = `'${sheet.name.replace(/'/g, "''")}'!`;
    const column = (index: number): string => {
        const letters = cellAddress({ row: 1, column: index }).slice(0, -1);
        return `${quoted}$${letters}$${range.top + 1}:$${letters}$${range.bottom}`;
    };
    const groups: CellValue[] = [];
    const seen = new Set<string>();
    for (let row = range.top + 1; row <= range.bottom; row++) {
        const value = plainValue(sheet.findRow(row)?.findCell(edit.group));
        if (value !== null && !seen.has(String(value).toLowerCase())) {
            seen.add(String(value).toLowerCase());
            groups.push(value as CellValue);
        }
    }
    if (!groups.length || groups.length > 2000) {
        throw new Error('The table needs a header and between 1 and 2000 groups.');
    }
    groups.sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
    const target = book.addWorksheet(edit.newName);
    const source = sheet.findRow(range.top);
    target.getCell('A1').value = source?.findCell(edit.group)?.text ?? '';
    target.getCell('B1').value = source?.findCell(edit.value)?.text ?? '';
    const measure = (row: number): string => {
        const count = `COUNTIF(${column(edit.group)},A${row})`;
        const sum = `SUMIF(${column(edit.group)},A${row},${column(edit.value)})`;
        return edit.measure === 'count' ? count : edit.measure === 'sum' ? sum : `${sum}/${count}`;
    };
    const format = sheet.findRow(range.top + 1)?.findCell(edit.value)?.numFmt;
    groups.forEach((group, index) => {
        target.getCell(index + 2, 1).value = group;
        target.getCell(index + 2, 2).value = { formula: measure(index + 2) };
    });
    const last = groups.length + 2;
    target.getCell(last, 1).value = edit.total;
    target.getCell(last, 2).value = { formula: edit.measure === 'average' ? `AVERAGE(${column(edit.value)})` : `SUM(B2:B${last - 1})` };
    for (let row = 1; row <= last; row++) {
        for (const index of [1, 2]) {
            const cell = target.getCell(row, index);
            if (row === 1 || row === last) {
                cell.font = { bold: true };
                cell.border = { [row === 1 ? 'bottom' : 'top']: { style: 'thin', color: { argb: 'FF7F7F7F' } } };
            }
            if (index === 2 && row > 1 && format && edit.measure !== 'count') {
                cell.numFmt = format;
            }
        }
    }
    target.getColumn(1).width = Math.min(42, Math.max(12, ...groups.map(group => String(group).length + 3)));
    target.getColumn(2).width = 18;
}

/** Splits a table into chart series: first row as names, first text (or date) column as categories. */
export function chartSeries(sheet: Worksheet, range: GridRange, kind: ChartKind): ChartSeries[] {
    const valueAt = (row: number, column: number): unknown => plainValue(sheet.findRow(row)?.findCell(column));
    // A status board is all text, so its first row is taken as the header it needs.
    const header = hasHeader(sheet, range) || (kind === 'status' && range.bottom > range.top);
    const top = range.top + (header ? 1 : 0);
    const reference = (first: number, last: number, column: number): { sheet: string; range: GridRange } => ({ sheet: sheet.name, range: { top: first, bottom: last, left: column, right: column } });
    const columns = Array.from({ length: range.right - range.left + 1 }, (_, index) => range.left + index);
    const numeric = (column: number): boolean => {
        const values = Array.from({ length: range.bottom - top + 1 }, (_, index) => valueAt(top + index, column)).filter(value => value !== null);
        return values.length > 0 && values.filter(value => typeof value === 'number').length > values.length / 2;
    };
    // A "Total" row would dwarf the rest of the chart.
    let bottom = range.bottom;
    if (bottom > top && /^\s*(?:grand\s+)?(?:total|sum|suma)\b/i.test(String(valueAt(bottom, range.left) ?? ''))) {
        bottom--;
    }
    const category = columns.length > 1 && (kind === 'scatter' || !numeric(columns[0])) ? columns[0] : undefined;
    let values = kind === 'status' ? columns.filter(column => column !== category).slice(0, 1) : columns.filter(column => column !== category && (numeric(column) || kind === 'timeline' && typeof valueAt(top, column) !== 'string'));
    if (['pie', 'doughnut', 'funnel', 'waterfall', 'progress'].includes(kind)) {
        values = values.slice(0, 1);
    } else if (kind === 'timeline') {
        values = values.slice(0, 2);
    }
    if (!values.length || (kind === 'timeline' && values.length < 2)) {
        throw new Error(kind === 'timeline' ? 'A timeline needs a name, a start and a duration column.' : 'Select a table with at least one column of numbers.');
    }
    return values.map((column, index) => ({
        ...(header ? { name: reference(range.top, range.top, column) } : {}),
        ...(category === undefined ? {} : { categories: reference(top, bottom, category) }),
        values: reference(top, bottom, column), color: CHART_COLORS[index % CHART_COLORS.length],
    }));
}

function importRows(book: Workbook, edit: Extract<SpreadsheetDataEdit, { op: 'import' }>): void {
    const known = book.getWorksheet(edit.sheet);
    const connection = known && connectedSource(known);
    if (known && (!edit.source || connection?.file !== edit.source)) {
        throw new Error('A sheet with this name already exists.');
    }
    const width = Math.max(1, ...edit.values.slice(0, SPREADSHEET_MAX_ROWS).map(row => row.length));
    if (edit.values.reduce((count, row) => count + row.length, 0) > MAX_CELLS * 4 || edit.values.length > SPREADSHEET_MAX_ROWS || width > SPREADSHEET_MAX_COLUMNS) {
        throw new Error('This file has too many cells.');
    }
    if (known && isProtected(known)) {
        throw new Error('These cells are protected. Unprotect the sheet first.');
    }
    const range: GridRange = { top: 1, left: 1, bottom: Math.max(1, edit.values.length), right: width };
    const target = known ?? book.addWorksheet(edit.sheet);
    if (connection) {
        // Refreshing replaces the data of the file only: what the person wrote beside or under it stays.
        const old = connection.range;
        const visit = (run: (cell: Cell, row: number, column: number) => void): void => target.eachRow(row => row.eachCell((cell, column) => run(cell, row.number, column)));
        visit((_cell, row, column) => {
            if (row <= range.bottom && column <= range.right && (row > old.bottom || column > old.right)) {
                throw new Error('The new data would cover other cells of this sheet.');
            }
        });
        visit((cell, row, column) => {
            if (row <= old.bottom && column <= old.right && cell.type !== ValueType.Merge) {
                cell.value = null;
            }
        });
    }
    edit.values.forEach((row, r) => row.forEach((item, c) => {
        const { value, numberFormat } = typeof item === 'string' ? typedValue(item) : { value: item, numberFormat: undefined };
        if (value !== null) {
            const cell = target.getCell(r + 1, c + 1);
            cell.value = value;
            if (numberFormat && (!cell.numFmt || cell.numFmt === 'General')) {
                cell.numFmt = numberFormat;
            }
        }
    }));
    if (edit.source) {
        setNote(target.getCell('A1'), `${CONNECTED}${edit.source} (${rangeAddress(range)})`);
    }
}

export function applyDataEdit(book: Workbook, edit: SpreadsheetDataEdit): void {
    if (edit.op === 'import') {
        return importRows(book, edit);
    }
    const sheet = book.getWorksheet(edit.sheet) as Sheet | undefined;
    if (!sheet || (sheet.state !== 'visible' && edit.op !== 'state')) {
        throw new Error('No such visible worksheet.');
    }
    switch (edit.op) {
        case 'move': return move(book, sheet, edit);
        case 'hide': case 'group':
            if (edit.first < 1 || edit.last < edit.first || edit.last - edit.first >= MAX_LINES) {
                throw new Error('Select fewer rows or columns.');
            }
            for (let line = edit.first; line <= edit.last; line++) {
                const properties = edit.axis === 'row' ? sheet.getRow(line) : sheet.getColumn(line);
                if (edit.op === 'hide') {
                    properties.hidden = edit.hidden;
                } else {
                    properties.outlineLevel = edit.on ? 1 : 0;
                    properties.hidden = edit.on && !!properties.hidden;
                }
            }
            return;
        case 'merge': {
            const range = area(edit.range);
            mergesOf(sheet).filter(box => box.left <= range.right && box.right >= range.left && box.top <= range.bottom && box.bottom >= range.top).forEach(box => sheet.unMergeCells(rangeAddress(box)));
            if (edit.on) {
                sheet.mergeCells(rangeAddress(range));
            }
            return;
        }
        case 'size':
            for (let index = edit.first; index <= Math.min(edit.last, edit.first + 999); index++) {
                if (edit.axis === 'row') {
                    // Zero goes back to the height the content needs.
                    sheet.getRow(index).height = !edit.pixels ? undefined as unknown as number : Math.round(Math.min(545, Math.max(8, edit.pixels)) * 75) / 100;
                } else {
                    sheet.getColumn(index).width = Math.round(Math.min(255, Math.max(1, (edit.pixels - 13) / 7)) * 100) / 100;
                }
            }
            return;
        case 'border': return border(sheet, edit);
        case 'erase': return erase(sheet, edit);
        case 'choice': return choice(sheet, edit);
        case 'scale': {
            const range = area(edit.range);
            const colors = edit.colors.map(value => ({ argb: `FF${value.slice(1).toUpperCase()}` }));
            const priority = 1 + Math.max(0, ...highlightRules(sheet).map(rule => rule.priority));
            const points = edit.progress ? [{ type: 'num', value: 0 }, { type: 'num', value: 1 }]
                : colors.length === 3 && edit.kind === 'colors' ? [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }] : [{ type: 'min' }, { type: 'max' }];
            const rule = edit.kind === 'colors' ? { type: 'colorScale', priority, cfvo: points, color: colors } : { type: 'dataBar', priority, cfvo: points, color: colors[0], gradient: false };
            sheet.addConditionalFormatting({ ref: rangeAddress(range), rules: [rule as unknown as ConditionalFormattingRule] });
            if (edit.progress) {
                each(sheet, range, cell => { cell.numFmt = '0%'; });
            }
            return;
        }
        case 'unrule': {
            const target = highlightRules(sheet)[edit.index];
            sheet.conditionalFormattings = (sheet.conditionalFormattings ?? []).map(entry => ({ ...entry, rules: entry.rules.filter(rule => rule !== target?.rule) })).filter(entry => entry.rules.length);
            return;
        }
        case 'sparkline': return setSparkline(sheet, edit.cell, edit.range ? { sheet: sheet.name, range: area(edit.range) } : undefined, edit.column);
        case 'link': {
            const cell = sheet.getCell(edit.cell);
            if (!edit.url) {
                cell.value = cell.text;
                return;
            }
            if (!/^(?:https?:\/\/|mailto:)[^\s"<>]{1,2000}$/i.test(edit.url)) {
                throw new Error('A link starts with https:// or mailto:.');
            }
            cell.value = { text: edit.text || edit.url, hyperlink: edit.url };
            cell.font = { ...cell.font, underline: true, color: { argb: 'FF2F6FDE' } };
            return;
        }
        case 'sort': return sort(sheet, edit);
        case 'filter':
            sheet.eachRow(row => { row.hidden = sheet.autoFilter && !edit.range ? false : row.hidden; });
            sheet.autoFilter = edit.range as Worksheet['autoFilter'];
            return;
        case 'filter-rows': {
            const range = filterRange(sheet);
            if (!range) {
                throw new Error('This sheet has no filter.');
            }
            const hidden = new Set(edit.hidden);
            for (let row = range.top + 1; row <= range.bottom; row++) {
                sheet.getRow(row).hidden = hidden.has(row);
            }
            return;
        }
        case 'freeze': {
            const { state: _state, xSplit: _x, ySplit: _y, topLeftCell: _cell, activePane: _pane, ...view } = (sheet.views?.[0] ?? {}) as unknown as Record<string, unknown>;
            sheet.views = [{ ...view, ...(edit.rows || edit.columns ? { state: 'frozen', xSplit: edit.columns, ySplit: edit.rows } : { state: 'normal' }) } as Worksheet['views'][number]];
            return;
        }
        case 'gridlines':
            sheet.views = [{ ...(sheet.views?.[0] ?? { state: 'normal' }), showGridLines: edit.show } as Worksheet['views'][number]];
            return;
        case 'protect': {
            if (hasPassword(sheet)) {
                throw new Error('This sheet is protected with a password.');
            }
            if (!edit.on) {
                sheet.sheetProtection = null;
                return;
            }
            if (edit.range) {
                // Only the chosen cells stay locked: every other cell of the working area is opened first.
                const range = area(edit.range);
                const alreadyOn = isProtected(sheet);
                if (!alreadyOn) {
                    for (let column = 1; column <= Math.max(26, sheet.columnCount); column++) {
                        sheet.getColumn(column).protection = { locked: false };
                    }
                    sheet.eachRow(row => row.eachCell({ includeEmpty: true }, cell => { cell.protection = { locked: false }; }));
                }
                each(sheet, range, cell => { cell.protection = { locked: true }; });
            }
            sheet.sheetProtection = { sheet: true };
            return;
        }
        case 'name': {
            const location = `'${sheet.name.replace(/'/g, "''")}'!${edit.range.replace(/([A-Z]+)(\d+)/gi, '$$$1$$$2')}`;
            const names = book.definedNames as unknown as { model: { name: string; ranges: string[] }[] };
            if (!edit.remove && (!/^[A-Za-z_][\w.]{0,60}$/.test(edit.name) || parseRange(edit.name) || /^R\d*C\d*$/i.test(edit.name))) {
                throw new Error('A name starts with a letter, has no spaces and does not look like a cell.');
            }
            const kept = names.model.filter(item => item.name.toLowerCase() !== edit.name.toLowerCase());
            names.model = edit.remove ? kept : [...kept, { name: edit.name, ranges: [location] }];
            return;
        }
        case 'state':
            if (!edit.visible && book.worksheets.filter(item => item.state === 'visible').length < 2) {
                throw new Error('A workbook needs one visible sheet.');
            }
            sheet.state = edit.visible ? 'visible' : 'hidden';
            return;
        case 'summary': return summary(book, sheet, edit);
        case 'chart': return addChart(sheet, edit.kind, edit.title, chartSeries(sheet, area(edit.range), edit.kind), edit.anchor);
        case 'drawing': return changeDrawing(sheet, edit.index, edit.anchor);
    }
}

/** The project file a sheet takes its data from, and the cells that hold it. */
export function connectedSource(sheet: Worksheet): { readonly file: string; readonly range: GridRange } | undefined {
    const note = noteText(sheet.findRow(1)?.findCell(1));
    const match = note.startsWith(CONNECTED) ? /^(.+) \(([A-Z]+\d+(?::[A-Z]+\d+)?)\)$/.exec(note.slice(CONNECTED.length).trim()) : undefined;
    const range = match && parseRange(match[2]);
    return match && range ? { file: match[1], range } : undefined;
}

export function filterRange(sheet: Worksheet): GridRange | undefined {
    const filter = sheet.autoFilter as unknown;
    if (typeof filter === 'string') {
        return parseRange(filter);
    }
    const { from, to } = (filter ?? {}) as { from?: unknown; to?: unknown };
    const text = (corner: unknown): string => typeof corner === 'string' ? corner : corner && typeof corner === 'object'
        ? cellAddress({ row: (corner as { row: number }).row, column: (corner as { column: number }).column }) : '';
    return from && to ? parseRange(`${text(from)}:${text(to)}`) : undefined;
}

export interface NamedRange { readonly name: string; readonly sheet: string; readonly range: GridRange }

export function namedRanges(book: Workbook): NamedRange[] {
    const model = (book.definedNames as unknown as { model?: { name: string; ranges: string[] }[] }).model ?? [];
    return model.flatMap(({ name, ranges }) => {
        const match = ranges.length === 1 ? /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(ranges[0]) : undefined;
        const range = match && parseRange(match[3].replace(/\$/g, ''));
        return match && range && !name.startsWith('_xlnm') ? [{ name, sheet: match[1]?.replace(/''/g, "'") ?? match[2], range }] : [];
    });
}

/** Rows and quoted fields of a CSV text; the separator is the one the first line uses most. */
export function parseCsv(source: string): string[][] {
    const text = source.replace(/^\uFEFF/, '');
    const head = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, '');
    const separator = [',', ';', '\t', '|'].reduce((best, item) => head.split(item).length > head.split(best).length ? item : best);
    const rows: string[][] = [[]];
    let field = '';
    let quoted = false;
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (quoted) {
            if (char !== '"') {
                field += char;
            } else if (text[index + 1] === '"') {
                field += '"';
                index++;
            } else {
                quoted = false;
            }
        } else if (char === '"' && !field) {
            quoted = true;
        } else if (char === separator || char === '\n') {
            rows[rows.length - 1].push(char === '\n' ? field.replace(/\r$/, '') : field);
            field = '';
            if (char === '\n') {
                rows.push([]);
            }
        } else {
            field += char;
        }
    }
    rows[rows.length - 1].push(field);
    if (rows[rows.length - 1].join('') === '') {
        rows.pop();
    }
    return rows;
}
