// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, type CellErrorValue, type CellFormulaValue, ValueType, Workbook, type Worksheet } from 'exceljs';
import FormulaParser = require('fast-formula-parser');
import JSZip = require('jszip');
import { type SpreadsheetDetail, type SpreadsheetEdit, type SpreadsheetFormat } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { parseCellAddress, parseRange, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';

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
    return !entries.some(name => /^xl\/(?:charts|drawings|pivot|externalLinks|embeddings|slicers|vbaProject|connections)/i.test(name))
        && !book.worksheets.some(sheet => (sheet as Worksheet & { sheetProtection?: unknown }).sheetProtection);
}

function formatCell(cell: Cell, format: SpreadsheetFormat): void {
    const { bold, italic, alignment, fill, color, numberFormat } = format;
    cell.style = { ...cell.style };
    if (bold !== undefined || italic !== undefined || color) {
        cell.font = {
            ...cell.font,
            ...(bold !== undefined ? { bold } : {}),
            ...(italic !== undefined ? { italic } : {}),
            ...(color ? { color: { argb: `FF${color.slice(1)}` } } : {}),
        };
    }
    if (alignment) {
        cell.alignment = { ...cell.alignment, horizontal: alignment };
    }
    if (fill) {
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
    if (!formula || formula.length > 2048 || /[|[\]{}\\]/.test(formula)
        || Array.from(formula.matchAll(/([\w.]+)\s*\(/g)).some(match => !SAFE_FUNCTIONS.has(match[1].toUpperCase()))) {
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

/** Apply to a private candidate. The viewer publishes it only after the workspace save succeeds. */
export function applySpreadsheetEdit(book: Workbook, edit: SpreadsheetEdit): void {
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
                formatCell(sheet.getCell(row, col), edit.format);
            }
        }
        return;
    }
    const start = parseCellAddress(edit.cell);
    if (!start || start.row + edit.values.length - 1 > SPREADSHEET_MAX_ROWS || start.column + edit.values[0].length - 1 > SPREADSHEET_MAX_COLUMNS) {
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
}
