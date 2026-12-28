// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, type CellFormulaValue, type CellValue, type DataValidation, type Style, ValueType, type Workbook, type Worksheet } from 'exceljs';
import { type GridRange, rangeAddress, SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS } from './spreadsheet-grid';
import { isProtected, type Sheet, validationOf } from './spreadsheet-data';
import { eachFormula, mergesOf, noteText, relocateFormula, setNote, translateFormula } from './spreadsheet-structure';
import { mapDrawingReferences } from './spreadsheet-chart';
import { typedValue } from './spreadsheet-typing';

interface CopiedCell {
    readonly value: CellValue;
    readonly formula?: string;
    /** What the formula gave: Excel's own result, when it uses a function this engine lacks. */
    readonly result?: CellFormulaValue['result'];
    /** Missing for text from another program, which keeps the look of the cells it lands on. */
    readonly style?: Partial<Style>;
    readonly numberFormat?: string;
    readonly note?: string;
    readonly rule?: DataValidation;
}

/** Cells taken from a sheet, or read from a text of another program. They do not change when the sheet does. */
export interface SheetClipboard {
    readonly sheet: string;
    readonly range: GridRange;
    readonly text: string;
    readonly cut: boolean;
    readonly cells: readonly (readonly CopiedCell[])[];
    /** Merged blocks, with 0-based corners counted from the first copied cell. */
    readonly merges: readonly GridRange[];
}

export type SpreadsheetPasteEdit = { op: 'paste'; sheet: string; target: GridRange; source: SheetClipboard; only?: 'values' | 'format' };

const MAX_CELLS = 50000;

function sizeOf(range: GridRange): readonly [number, number] {
    return [range.bottom - range.top + 1, range.right - range.left + 1];
}

export function takeCells(sheet: Worksheet, range: GridRange, text: string, cut: boolean): SheetClipboard {
    const [height, width] = sizeOf(range);
    if (height * width > MAX_CELLS) {
        throw new Error('Select fewer cells to copy.');
    }
    const cells = Array.from({ length: height }, (_, r) => Array.from({ length: width }, (__, c): CopiedCell => {
        const cell = sheet.findRow(range.top + r)?.findCell(range.left + c);
        if (!cell) {
            return { value: null, style: {} };
        }
        const rule = validationOf(sheet, cell.address);
        const note = noteText(cell);
        return {
            value: cell.type === ValueType.Merge || cell.type === ValueType.Formula ? null : structuredClone(cell.value), style: structuredClone(cell.style),
            ...(cell.type === ValueType.Formula ? { formula: cell.formula, result: structuredClone(cell.result) } : {}), ...(note ? { note } : {}), ...(rule ? { rule: structuredClone(rule) } : {}),
        };
    }));
    const merges = mergesOf(sheet as Sheet).filter(box => box.top >= range.top && box.bottom <= range.bottom && box.left >= range.left && box.right <= range.right)
        .map(box => ({ top: box.top - range.top, bottom: box.bottom - range.top, left: box.left - range.left, right: box.right - range.left }));
    return { sheet: sheet.name, range, text, cut, cells, merges };
}

/** Rows and columns of a text copied in another program: tabs between cells, quotes around cells with line breaks. */
export function readCells(text: string): SheetClipboard {
    const rows: string[][] = [[]];
    const source = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
    for (const match of source.matchAll(/(?:"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*))(\t|\n|$)/g)) {
        rows[rows.length - 1].push(match[1]?.replace(/""/g, '"') ?? match[2] ?? '');
        if (match[3] === '\n') {
            rows.push([]);
        } else if (!match[3]) {
            break;
        }
    }
    const width = Math.max(...rows.map(row => row.length));
    if (rows.length * width > MAX_CELLS) {
        throw new Error('Select fewer cells to copy.');
    }
    const cells = rows.map(row => Array.from({ length: width }, (_, index): CopiedCell => {
        const item = row[index] ?? '';
        if (item.startsWith('=') && item.length > 1) {
            return { value: null, formula: item.slice(1) };
        }
        const { value, numberFormat } = typedValue(item);
        return { value: typeof value === 'string' && value.startsWith("'") ? value.slice(1) : value, ...(numberFormat ? { numberFormat } : {}) };
    }));
    return { sheet: '', range: { top: 1, left: 1, bottom: rows.length, right: width }, text, cut: false, cells, merges: [] };
}

/** Where the cells land: the selection when copies fill it exactly, or one copy from its first cell. */
export function pasteArea(target: GridRange, source: SheetClipboard): GridRange {
    const [height, width] = sizeOf(source.range);
    const [rows, columns] = sizeOf(target);
    const whole = target.bottom === SPREADSHEET_MAX_ROWS || target.right === SPREADSHEET_MAX_COLUMNS;
    const tiles = !source.cut && !whole && rows % height === 0 && columns % width === 0;
    return { top: target.top, left: target.left, bottom: target.top + (tiles ? rows : height) - 1, right: target.left + (tiles ? columns : width) - 1 };
}

function overlaps(a: GridRange, b: GridRange): boolean {
    return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

function clear(cell: Cell): void {
    if (cell.type !== ValueType.Merge) {
        cell.value = null;
    }
    cell.style = {};
    setNote(cell, undefined);
}

export function pasteCells(book: Workbook, edit: SpreadsheetPasteEdit): void {
    const { source, only } = edit;
    const sheet = book.getWorksheet(edit.sheet) as Sheet | undefined;
    if (!sheet || sheet.state !== 'visible') {
        throw new Error('No such visible worksheet.');
    }
    const area = pasteArea(edit.target, source);
    const [height, width] = sizeOf(source.range);
    if (area.bottom > SPREADSHEET_MAX_ROWS || area.right > SPREADSHEET_MAX_COLUMNS || sizeOf(area)[0] * sizeOf(area)[1] > MAX_CELLS) {
        throw new Error('The copied cells do not fit here.');
    }
    const from = source.cut ? book.getWorksheet(source.sheet) as Sheet | undefined : undefined;
    if (from && isProtected(from)) {
        throw new Error('These cells are protected. Unprotect the sheet first.');
    }
    const [down, across] = [area.top - source.range.top, area.left - source.range.left];
    const model = sheet.dataValidations?.model;
    if (from) {
        for (const box of mergesOf(from).filter(item => overlaps(item, source.range))) {
            from.unMergeCells(rangeAddress(box));
        }
        for (let row = source.range.top; row <= source.range.bottom; row++) {
            for (let column = source.range.left; column <= source.range.right; column++) {
                const cell = from.getCell(row, column);
                clear(cell);
                delete from.dataValidations?.model[cell.address];
            }
        }
        // Formulas, names and charts keep pointing to the cells that moved.
        eachFormula(book, (cell, owner) => {
            cell.value = { formula: relocateFormula(cell.formula, owner.name, from.name, source.range, down, across, sheet.name), result: cell.result };
        });
        const names = book.definedNames as unknown as { model: { name: string; ranges: string[] }[] };
        names.model = names.model.map(item => ({ ...item, ranges: item.ranges.map(range => relocateFormula(range, '', from.name, source.range, down, across, sheet.name)) }));
        book.eachSheet(other => mapDrawingReferences(other, formula => relocateFormula(formula, '', from.name, source.range, down, across, sheet.name)));
    }
    if (!only) {
        const covered = mergesOf(sheet).filter(box => overlaps(box, area));
        if (covered.some(box => box.top < area.top || box.bottom > area.bottom || box.left < area.left || box.right > area.right)
            && !(height === 1 && width === 1)) {
            throw new Error('Cannot paste over part of a merged block.');
        }
        if (height > 1 || width > 1) {
            covered.forEach(box => sheet.unMergeCells(rangeAddress(box)));
        }
    }
    for (let row = area.top; row <= area.bottom; row++) {
        for (let column = area.left; column <= area.right; column++) {
            const [r, c] = [(row - area.top) % height, (column - area.left) % width];
            const copied = source.cells[r][c];
            const cell = sheet.getCell(row, column);
            if (cell.type === ValueType.Merge) {
                continue;
            }
            if (only !== 'format') {
                if (copied.formula === undefined) {
                    cell.value = structuredClone(copied.value);
                } else {
                    const formula = from ? relocateFormula(copied.formula, from.name, from.name, source.range, down, across, sheet.name, sheet.name)
                        : source.sheet ? translateFormula(copied.formula, row - source.range.top - r, column - source.range.left - c) : copied.formula;
                    // The old result only holds while the formula reads the same cells: moved, or copied without relative references.
                    cell.value = { formula, ...(from || formula === copied.formula ? { result: structuredClone(copied.result) } : {}) };
                }
            }
            if (only !== 'values') {
                if (copied.style) {
                    cell.style = structuredClone(copied.style);
                } else if (copied.numberFormat && (!cell.numFmt || cell.numFmt === 'General')) {
                    cell.style = { ...cell.style, numFmt: copied.numberFormat };
                }
            }
            if (!only && source.sheet) {
                setNote(cell, copied.note);
                if (copied.rule && model) {
                    model[cell.address] = structuredClone(copied.rule);
                } else if (model) {
                    delete model[cell.address];
                }
            }
        }
    }
    if (!only) {
        for (let top = area.top; top <= area.bottom; top += height) {
            for (let left = area.left; left <= area.right; left += width) {
                for (const box of source.merges) {
                    sheet.mergeCells(top + box.top, left + box.left, top + box.bottom, left + box.right);
                }
            }
        }
    }
}
