// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, type CellErrorValue, type CellFormulaValue, ValueType, Workbook, type Worksheet } from 'exceljs';
import FormulaParser = require('fast-formula-parser');
import { type SpreadsheetDetail, type SpreadsheetEdit, type SpreadsheetFormat } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { type GridRange, parseCellAddress, parseRange, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';
import { SPREADSHEET_FUNCTIONS } from './spreadsheet-functions';
import { drawingsOf, mapDrawingReferences } from './spreadsheet-chart';
import { applyDataEdit, isProtected, namedRanges, type SpreadsheetDataEdit } from './spreadsheet-data';
import { pasteCells, type SpreadsheetPasteEdit } from './spreadsheet-clipboard';
import { applyUserEdit, renameReference, restoreTextRules, type SpreadsheetUserEdit } from './spreadsheet-structure';

export function spreadsheetDetail(cell: Cell): SpreadsheetDetail {
    const raw = cell.type === ValueType.Formula ? cell.result : cell.value;
    const error = raw && typeof raw === 'object' && 'error' in raw ? raw.error : undefined;
    return {
        address: cell.address,
        value: raw === undefined || raw === null || error ? null : raw instanceof Date ? raw.toISOString() : typeof raw === 'object' ? cell.text : raw,
        ...(cell.formula ? { formula: `=${cell.formula}` } : {}),
        ...(cell.numFmt ? { numberFormat: cell.numFmt } : {}),
        ...(error ? { error } : {}),
    };
}

export function formattedNumber(value: number | string, pattern: string): string {
    try {
        return FormulaParser.SSF.format(pattern, value);
    } catch {
        return String(value);
    }
}

// ExcelJS cannot round-trip these parts. Leave the original intact instead of silently discarding them.
export function editableWorkbook(entries: readonly string[]): boolean {
    // Cell notes are the one drawing it keeps: a legacy VML part next to a comments part, with no relations of its own.
    const notes = entries.some(name => /^xl\/comments\d*\.xml$/i.test(name));
    return !entries.some(name => /^xl\/(?:charts|drawings|pivot|externalLinks|embeddings|slicers|vbaProject|connections|ctrlProps|threadedComments|chartsheets|dialogsheets)/i.test(name)
        && !(notes && /^xl\/drawings\/(?:vmlDrawing\d+\.vml)?$/i.test(name)));
}

const BORDER = { style: 'thin' as const, color: { argb: 'FF7F7F7F' } };

function formatCell(cell: Cell, format: SpreadsheetFormat, box: GridRange): void {
    const { bold, italic, underline, strikethrough, alignment, verticalAlignment, wrap, fontSize, border, fill, color, numberFormat } = format;
    cell.style = { ...cell.style };
    if (bold !== undefined || italic !== undefined || underline !== undefined || strikethrough !== undefined || fontSize || color) {
        const { color: textColor, ...font } = cell.font ?? {};
        cell.font = {
            ...font,
            ...(textColor && color !== 'none' ? { color: textColor } : {}),
            ...(underline !== undefined ? { underline } : {}),
            ...(strikethrough !== undefined ? { strike: strikethrough } : {}),
            ...(fontSize ? { size: fontSize } : {}),
            ...(bold !== undefined ? { bold } : {}),
            ...(italic !== undefined ? { italic } : {}),
            ...(color && color !== 'none' ? { color: { argb: `FF${color.slice(1)}` } } : {}),
        };
    }
    if (alignment || verticalAlignment || wrap !== undefined) {
        const { horizontal, ...rest } = cell.alignment ?? {};
        const next = alignment ?? horizontal;
        cell.alignment = {
            ...rest,
            ...(next && next !== 'auto' ? { horizontal: next } : {}),
            ...(verticalAlignment ? { vertical: verticalAlignment } : {}),
            ...(wrap !== undefined ? { wrapText: wrap } : {}),
        };
    }
    if (border) {
        const row = Number(cell.row);
        const column = Number(cell.col);
        const edge = (outer: boolean): boolean => border === 'all' || (border === 'outer' && outer);
        cell.border = border === 'none' ? {} : {
            ...cell.border,
            ...(edge(row === box.top) ? { top: BORDER } : {}),
            ...(edge(row === box.bottom) ? { bottom: BORDER } : {}),
            ...(edge(column === box.left) ? { left: BORDER } : {}),
            ...(edge(column === box.right) ? { right: BORDER } : {}),
        };
    }
    if (fill === 'none') {
        cell.fill = { type: 'pattern', pattern: 'none' };
    } else if (fill) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${fill.slice(1)}` } };
    }
    if (numberFormat) {
        cell.numFmt = numberFormat;
    }
}

/** Everything the engine calculates, except the one function that opens an address. */
const SAFE_FUNCTIONS = new Set([...new FormulaParser({ onCell: () => null, onRange: () => [] }).supportedFunctions(), ...Object.keys(SPREADSHEET_FUNCTIONS)]
    .filter(name => name !== 'WEBSERVICE'));

/** Replaces a sheet's name before `!`, outside texts. */
function renameInFormula(formula: string, name: string, next: string): string {
    return formula.replace(/"(?:[^"]|"")*"|'((?:[^']|'')+)'!|([A-Za-z_][\w.]*)!/g, (text, quoted, plain) =>
        (quoted?.replace(/''/g, "'") ?? plain)?.toLowerCase() === name.toLowerCase() ? next : text);
}

function validateFormula(formula: string): void {
    // No links, DDE or external functions in formulas written to a user's workbook.
    // Texts and quoted sheet names such as 'Data (2)' are not calls.
    const code = formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')+'(?=!)/g, '_');
    if (!formula || formula.length > 2048 || /[|[\]{}\\]/.test(formula)
        || Array.from(code.matchAll(/([\w.]+)\s*\(/g)).some(match => !SAFE_FUNCTIONS.has(match[1].toUpperCase()))) {
        throw new Error('Unsupported spreadsheet formula.');
    }
}

/** Cache scalar results for Excel, the visible grid and office_read. Each recursive level needs its own parser state. */
function recalculate(book: Workbook, written?: (cell: Cell) => boolean): void {
    const names = new Map(namedRanges(book).map(item => [item.name.toLowerCase(), item]));
    const cache = new Map<Cell, unknown>();
    const parsers: FormulaParser[] = [];
    let budget = 100000;
    const evaluate = (cell: Cell | undefined, depth: number): unknown => {
        if (!cell) {
            return null;
        }
        if (cell.type !== ValueType.Formula) {
            const raw = cell.value;
            // An error typed or imported as a value spreads to the formulas that use it, as in Excel.
            return raw instanceof Date ? raw.getTime() / 86400000 + 25569 : raw && typeof raw === 'object'
                ? 'error' in raw ? new FormulaParser.FormulaError(String(raw.error)) : cell.text : raw;
        }
        if (cache.has(cell)) {
            return cache.get(cell);
        }
        if (depth > 32 || --budget < 0) {
            throw new Error('Formula calculation limit exceeded.');
        }
        cache.set(cell, new FormulaParser.FormulaError('#REF!'));
        const lookup = (name: string, row: number, col: number): unknown => {
            const target = book.getWorksheet(name);
            if (!target || row < 1 || col < 1 || row > SPREADSHEET_MAX_ROWS || col > SPREADSHEET_MAX_COLUMNS) {
                return new FormulaParser.FormulaError('#REF!');
            }
            return evaluate(target.findRow(row)?.findCell(col), depth + 1);
        };
        const formula = cell.formula;
        try {
            validateFormula(formula);
        } catch (error) {
            // A formula this engine lacks keeps the result Excel saved; only a new one is refused.
            if (written?.(cell)) {
                throw error;
            }
            const kept = cell.result;
            const value = kept && typeof kept === 'object' && 'error' in kept ? new FormulaParser.FormulaError(String(kept.error))
                : kept instanceof Date ? kept.getTime() / 86400000 + 25569 : kept ?? null;
            cache.set(cell, value);
            return value;
        }
        const parser = parsers[depth] ??= new FormulaParser({
            functions: SPREADSHEET_FUNCTIONS,
            onVariable: name => {
                const item = names.get(name.toLowerCase());
                return item && { sheet: item.sheet, from: { row: item.range.top, col: item.range.left }, to: { row: item.range.bottom, col: item.range.right } };
            },
            onCell: ref => lookup(ref.sheet, ref.row, ref.col),
            onRange: ({ sheet, from, to }) => {
                const rows = to.row - from.row + 1;
                const cols = to.col - from.col + 1;
                budget -= rows * cols;
                if (rows < 1 || cols < 1 || budget < 0) {
                    throw new Error('Formula range too large.');
                }
                return Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (__, c) => lookup(sheet, from.row + r, from.col + c)));
            },
        });
        let value: unknown;
        try {
            value = /^(?:.+!)?\$?[A-Z]{1,3}\$?\d+:\$?[A-Z]{1,3}\$?\d+$/i.test(formula)
                ? new FormulaParser.FormulaError('#VALUE!') : parser.parse(formula, { ...cell.fullAddress, sheet: cell.worksheet.name });
        } catch {
            value = new FormulaParser.FormulaError('#VALUE!');
        }
        if (budget < 0) {
            throw new Error('Formula calculation limit exceeded.');
        }
        let result: CellFormulaValue['result'];
        if (typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean' || typeof value === 'string') {
            result = value;
        } else {
            const error = String(value);
            result = { error: ['#REF!', '#NAME?', '#DIV/0!', '#N/A', '#NUM!', '#NULL!'].includes(error) ? error as CellErrorValue['error'] : '#VALUE!' };
            value = new FormulaParser.FormulaError(result.error);
        }
        cell.value = { formula, result };
        cache.set(cell, value);
        return value;
    };
    book.eachSheet(sheet => sheet.eachRow(row => row.eachCell(cell => {
        if (cell.type === ValueType.Formula) {
            evaluate(cell, 0);
        }
    })));
    book.calcProperties.fullCalcOnLoad = true;
}

const DEFAULT_WIDTH = 8.43;
/** The width the viewer draws a column without one with: fitting never makes it look narrower. */
const VIEW_WIDTH = 13;
const MAX_FITTED_WIDTH = 42;

/** Widens (never narrows) a column so the numbers of some rows, and optionally their texts, are not cut. */
function fitColumn(sheet: Worksheet, column: number, top: number, bottom: number, texts: boolean): void {
    let width = 0;
    for (let row = top; row <= bottom; row++) {
        const line = sheet.findRow(row);
        const cell = line?.findCell(column);
        const value = cell?.type === ValueType.Formula ? cell.result : cell?.value;
        if (!cell || value === null || value === undefined || cell.isMerged || cell.alignment?.wrapText) {
            continue;
        }
        const number = typeof value === 'number';
        // A lone text in its row is a title or a note: it runs over the empty cells instead.
        if (!number && (!texts || line!.actualCellCount < 2)) {
            continue;
        }
        const length = (number ? formattedNumber(value, cell.numFmt ?? 'General') : cell.text).length;
        width = Math.max(width, (length * (cell.font?.bold ? 1.12 : 1) + 1.5) * (cell.font?.size ?? 11) / 11);
    }
    const target = sheet.getColumn(column);
    if (width > (target.width ?? sheet.properties.defaultColWidth ?? DEFAULT_WIDTH)) {
        target.width = Math.min(MAX_FITTED_WIDTH, Math.max(target.width === undefined ? VIEW_WIDTH : 0, Math.ceil(width)));
    }
}

export type SheetEdit = SpreadsheetEdit | SpreadsheetUserEdit | SpreadsheetDataEdit | SpreadsheetPasteEdit;

const DATA_EDITS: ReadonlySet<string> = new Set<SpreadsheetDataEdit['op']>(['size', 'border', 'erase', 'choice', 'scale', 'unrule', 'sparkline', 'link', 'sort', 'filter', 'filter-rows',
    'freeze', 'gridlines', 'protect', 'name', 'state', 'import', 'summary', 'chart', 'drawing', 'move', 'hide', 'group', 'merge']);

function isDataEdit(edit: SheetEdit): edit is SpreadsheetDataEdit {
    return DATA_EDITS.has(edit.op);
}

/** A protected sheet takes no edit but typing in its open cells, taking the protection off, and what does not change it. */
function guardProtection(book: Workbook, edit: SheetEdit): void {
    const sheet = book.getWorksheet(edit.sheet);
    if (!sheet || !isProtected(sheet) || ['protect', 'import', 'summary', 'state', 'gridlines', 'name'].includes(edit.op) || (edit.op === 'sheet' && edit.action === 'duplicate')) {
        return;
    }
    const start = edit.op === 'write_cells' ? parseCellAddress(edit.cell) : undefined;
    if (edit.op !== 'write_cells' || !start || edit.values.some((row, r) => row.some((_value, c) => sheet.getCell(start.row + r, start.column + c).protection?.locked !== false))) {
        throw new Error('These cells are protected. Unprotect the sheet first.');
    }
}

/** Apply to a private candidate. The viewer publishes it only after the workspace save succeeds. */
export function applySpreadsheetEdit(book: Workbook, edit: SheetEdit): void {
    restoreTextRules(book);
    guardProtection(book, edit);
    if (isDataEdit(edit)) {
        applyDataEdit(book, edit);
        if (edit.op === 'sort' || edit.op === 'summary' || edit.op === 'erase' || edit.op === 'choice' || edit.op === 'import' || edit.op === 'name' || edit.op === 'move' || edit.op === 'merge') {
            recalculate(book);
        }
        return;
    }
    if (edit.op === 'paste') {
        pasteCells(book, edit);
        // Formulas from another program must be ones this engine knows; copied ones keep working or keep failing as they did.
        const { top, left } = edit.target;
        const external = !edit.source.sheet;
        recalculate(book, cell => external && cell.worksheet.name === edit.sheet && Number(cell.row) >= top && Number(cell.col) >= left && !cell.result);
        return;
    }
    if (edit.op === 'shift' || edit.op === 'fill' || edit.op === 'note' || edit.op === 'highlight' || edit.op === 'sheet') {
        applyUserEdit(book, edit);
        if (edit.op === 'shift' || edit.op === 'fill') {
            recalculate(book);
        }
        return;
    }
    if (edit.op === 'create' || (edit.op === 'manage_sheets' && edit.action === 'add')) {
        book.addWorksheet(edit.sheet);
        return;
    }
    const sheet = book.getWorksheet(edit.sheet);
    if (!sheet || sheet.state !== 'visible') {
        throw new Error('No such visible worksheet.');
    }
    if (edit.op === 'manage_sheets') {
        // ExcelJS does not rewrite references when renaming a sheet.
        const { name } = sheet;
        const next = `'${edit.newName!.replace(/'/g, "''")}'!`;
        book.eachSheet(other => {
            other.eachRow(row => row.eachCell(cell => {
                if (cell.type === ValueType.Formula && cell.formula.includes('!')) {
                    cell.value = { formula: renameInFormula(cell.formula, name, next), result: cell.result };
                }
            }));
            mapDrawingReferences(other, formula => renameReference(formula, name, edit.newName!));
        });
        const names = book.definedNames as unknown as { model: { name: string; ranges: string[] }[] };
        const renamed = names.model.map(item => ({ ...item, ranges: item.ranges.map(range => renameInFormula(range, name, next)) }));
        sheet.name = edit.newName!;
        names.model = renamed;
        return;
    }
    if (edit.op === 'add_chart') {
        // Below everything the sheet already shows.
        const row = Math.max(sheet.rowCount, ...drawingsOf(sheet).map(item => item.anchor.toRow)) + 2;
        const at = parseRange(edit.range);
        const column = at?.left ?? 1;
        applyDataEdit(book, { op: 'chart', sheet: edit.sheet, range: edit.range, kind: edit.type, title: edit.title,
            anchor: { fromRow: row, fromColumn: column, fromX: 0, fromY: 0, toRow: row + 12, toColumn: column + 5, toX: 0, toY: 0 } });
        return;
    }
    if (edit.op === 'format_cells') {
        const box = parseRange(edit.range);
        if (!box || (box.bottom - box.top + 1) * (box.right - box.left + 1) > 20000) {
            throw new Error('Invalid format range.');
        }
        for (let col = box.left; col <= box.right; col++) {
            if (edit.format.width !== undefined) {
                sheet.getColumn(col).width = edit.format.width;
            }
            for (let row = box.top; row <= box.bottom; row++) {
                formatCell(sheet.getCell(row, col), edit.format, box);
            }
            if (edit.format.width === undefined) {
                fitColumn(sheet, col, box.top, box.bottom, false);
            }
        }
        return;
    }
    const start = parseCellAddress(edit.cell);
    if (!start || start.row + edit.values.length - 1 > SPREADSHEET_MAX_ROWS || start.column + Math.max(...edit.values.map(row => row.length)) - 1 > SPREADSHEET_MAX_COLUMNS) {
        throw new Error('Invalid cell range.');
    }
    edit.values.forEach((row, r) => row.forEach((value, c) => {
        const cell = sheet.getCell(start.row + r, start.column + c);
        if (cell.type === ValueType.Merge) {
            throw new Error('Edit the top-left cell of the merged range.');
        }
        if (typeof value === 'string' && value.startsWith('=')) {
            cell.value = { formula: value.slice(1) };
        } else {
            cell.value = typeof value === 'string' && value.startsWith("'") ? value.slice(1) : value;
        }
    }));
    const width = Math.max(...edit.values.map(row => row.length));
    recalculate(book, cell => cell.worksheet === sheet && Number(cell.row) >= start.row && Number(cell.row) < start.row + edit.values.length
        && Number(cell.col) >= start.column && Number(cell.col) < start.column + width);
    // A block of data gets columns that show it whole. One typed cell only widens its column for a number, as in Excel.
    const block = edit.values.some(row => row.length > 1);
    for (let column = 0; column < width; column++) {
        fitColumn(sheet, start.column + column, start.row, start.row + edit.values.length - 1, block);
    }
}
