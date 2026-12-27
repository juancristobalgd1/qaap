// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, type CellErrorValue, type CellFormulaValue, ValueType, Workbook, type Worksheet } from 'exceljs';
import FormulaParser = require('fast-formula-parser');
import JSZip = require('jszip');
import { type SpreadsheetDetail, type SpreadsheetEdit, type SpreadsheetFormat } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { type GridRange, parseCellAddress, parseRange, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';
import { applyUserEdit, restoreTextRules, type SpreadsheetUserEdit } from './spreadsheet-structure';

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

export function formattedNumber(value: number, pattern: string): string {
    try {
        return FormulaParser.SSF.format(pattern, value);
    } catch {
        return String(value);
    }
}

/**
 * Some writers (including openpyxl) use the default spreadsheetDrawing namespace. ExcelJS 4 only understands
 * xdr:wsDr and fails while reconciling its anchors. Retry with empty drawing parts in a transient read-only copy.
 */
export async function loadSpreadsheet(data: ArrayBuffer, entries: readonly string[]): Promise<Workbook> {
    const book = new Workbook();
    try {
        await book.xlsx.load(data);
        return book;
    } catch (error) {
        const drawings = entries.filter(name => /^xl\/drawings\/drawing\d+\.xml$/i.test(name));
        if (!drawings.length) {
            throw error;
        }
        const archive = await JSZip.loadAsync(data);
        for (const drawing of drawings) {
            archive.file(drawing, '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"></xdr:wsDr>');
        }
        const copy = new Workbook();
        await copy.xlsx.load(await archive.generateAsync({ type: 'arraybuffer' }));
        return copy;
    }
}

// ExcelJS cannot round-trip these parts. Leave the original intact instead of silently discarding them.
export function editableWorkbook(entries: readonly string[], book: Workbook): boolean {
    // Cell notes are the one drawing it keeps: a legacy VML part next to a comments part, with no relations of its own.
    const notes = entries.some(name => /^xl\/comments\d*\.xml$/i.test(name));
    return !entries.some(name => /^xl\/(?:charts|drawings|pivot|externalLinks|embeddings|slicers|vbaProject|connections|ctrlProps|threadedComments)/i.test(name)
        && !(notes && /^xl\/drawings\/(?:vmlDrawing\d+\.vml)?$/i.test(name)))
        && !book.worksheets.some(sheet => (sheet as Worksheet & { sheetProtection?: unknown }).sheetProtection);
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

const SAFE_FUNCTIONS = new Set(('SUM AVERAGE MIN MAX COUNT COUNTA COUNTIF SUMIF IF IFERROR AND OR NOT '
    + 'ROUND ROUNDUP ROUNDDOWN ABS SQRT INT MOD PRODUCT CONCATENATE LEN LEFT RIGHT UPPER LOWER TRIM').split(' '));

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
function recalculate(book: Workbook): void {
    const cache = new Map<Cell, unknown>();
    const parsers: FormulaParser[] = [];
    let budget = 100000;
    const evaluate = (cell: Cell | undefined, depth: number): unknown => {
        if (!cell) {
            return null;
        }
        if (cell.type !== ValueType.Formula) {
            const raw = cell.value;
            return raw instanceof Date ? raw.getTime() / 86400000 + 25569 : raw && typeof raw === 'object' ? cell.text : raw;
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
        const parser = parsers[depth] ??= new FormulaParser({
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
        const formula = cell.formula;
        validateFormula(formula);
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
        target.width = Math.min(MAX_FITTED_WIDTH, Math.ceil(width));
    }
}

/** Apply to a private candidate. The viewer publishes it only after the workspace save succeeds. */
export function applySpreadsheetEdit(book: Workbook, edit: SpreadsheetEdit | SpreadsheetUserEdit): void {
    restoreTextRules(book);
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
        book.eachSheet(other => other.eachRow(row => row.eachCell(cell => {
            if (cell.formula?.includes('!')) {
                throw new Error('Cannot safely rename a worksheet with cross-sheet formulas.');
            }
        })));
        sheet.name = edit.newName!;
        return;
    }
    if (edit.op === 'format_cells') {
        const box = parseRange(edit.range);
        if (!box || (box.bottom - box.top + 1) * (box.right - box.left + 1) > 2000) {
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
    recalculate(book);
    // A block of data gets columns that show it whole. One typed cell only widens its column for a number, as in Excel.
    const block = edit.values.some(row => row.length > 1);
    for (let column = 0; column < Math.max(...edit.values.map(row => row.length)); column++) {
        fitColumn(sheet, start.column + column, start.row, start.row + edit.values.length - 1, block);
    }
}
