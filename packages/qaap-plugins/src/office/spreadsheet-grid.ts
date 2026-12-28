// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

/** Excel's sheet limits; the grid never extends past them. */
export const SPREADSHEET_MAX_ROWS = 1048576;
export const SPREADSHEET_MAX_COLUMNS = 16384;
export const GRID_ROW_HEADER_WIDTH = 48;
export const GRID_COLUMN_HEADER_HEIGHT = 28;
/** Cells rendered beyond the visible window on every side, so small scrolls never show a blank edge. */
export const GRID_OVERSCAN = 4;
export const GRID_GROW_ROWS = 200;
export const GRID_GROW_COLUMNS = 50;

export interface GridCell {
    readonly row: number;
    readonly column: number;
}

/** Inclusive, 1-based bounds of a selection or a merged block. */
export interface GridRange {
    readonly top: number;
    readonly left: number;
    readonly bottom: number;
    readonly right: number;
}

export interface GridIndexRange {
    readonly first: number;
    readonly last: number;
}

/** A1 column letters: 1 is A, 26 is Z, 27 is AA, 16384 is XFD. */
export function columnLabel(index: number): string {
    let label = '';
    for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
        label = String.fromCharCode(65 + (value - 1) % 26) + label;
    }
    return label;
}

export function cellAddress(cell: GridCell): string {
    return `${columnLabel(cell.column)}${cell.row}`;
}

/** Parses an A1 reference inside the sheet limits; returns undefined for anything else. */
export function parseCellAddress(text: string): GridCell | undefined {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(text.trim());
    if (!match) {
        return undefined;
    }
    let column = 0;
    for (const letter of match[1].toUpperCase()) {
        column = column * 26 + (letter.charCodeAt(0) - 64);
    }
    const row = Number(match[2]);
    if (column > SPREADSHEET_MAX_COLUMNS || row > SPREADSHEET_MAX_ROWS) {
        return undefined;
    }
    return { row, column };
}

/** Parses "B2:D5" or a single "B2" into a range; undefined when either corner is outside the sheet limits. */
export function parseRange(text: string): GridRange | undefined {
    const [start, end = start] = text.split(':');
    const first = parseCellAddress(start ?? '');
    const last = parseCellAddress(end ?? '');
    return first && last ? rangeBetween(first, last) : undefined;
}

/** Shrinks a merged block so it ends at the last rendered row and column; its top-left stays where the sheet puts it. */
export function clipBox(box: GridRange, rows: GridIndexRange, columns: GridIndexRange): GridRange {
    return {
        top: box.top,
        left: box.left,
        bottom: Math.max(box.top, Math.min(box.bottom, rows.last)),
        right: Math.max(box.left, Math.min(box.right, columns.last)),
    };
}

/**
 * The pixel size of a block (or a single cell, as a one-cell block) drawn for the current window: the block is cut at the
 * last rendered row and column, so its size follows the window as it moves. Its top-left stays at the block's own corner.
 */
export function mergedFrame(box: GridRange, rows: GridIndexRange, columns: GridIndexRange, rowAxis: GridAxis, columnAxis: GridAxis): { width: number; height: number } {
    const clipped = clipBox(box, rows, columns);
    return {
        width: columnAxis.offset(clipped.right + 1) - columnAxis.offset(box.left),
        height: rowAxis.offset(clipped.bottom + 1) - rowAxis.offset(box.top),
    };
}

/**
 * How far (px) a text may run past its cell over the empty cells to its right, as in Excel. Stops at the first cell that
 * is not empty and after `last`, the last column of the same pane or window.
 */
export function spillWidth(column: number, last: number, columnAxis: GridAxis, isEmpty: (column: number) => boolean): number {
    let next = column + 1;
    while (next <= last && isEmpty(next)) {
        next++;
    }
    return columnAxis.offset(next) - columnAxis.offset(column + 1);
}

/** The range between an anchor and an active cell, normalised so top-left comes first. */
export function rangeBetween(anchor: GridCell, active: GridCell): GridRange {
    return {
        top: Math.min(anchor.row, active.row),
        left: Math.min(anchor.column, active.column),
        bottom: Math.max(anchor.row, active.row),
        right: Math.max(anchor.column, active.column),
    };
}

/** The block a drag of the fill handle covers: `from` grown towards the cell, along the axis the drag went further on. */
export function fillTarget(from: GridRange, over: GridCell): GridRange {
    const rows = over.row > from.bottom ? over.row - from.bottom : Math.min(0, over.row - from.top);
    const columns = over.column > from.right ? over.column - from.right : Math.min(0, over.column - from.left);
    if (Math.abs(rows) >= Math.abs(columns)) {
        return { ...from, top: Math.min(from.top, over.row), bottom: Math.max(from.bottom, over.row) };
    }
    return { ...from, left: Math.min(from.left, over.column), right: Math.max(from.right, over.column) };
}

export function rangeAddress(range: GridRange): string {
    const first = cellAddress({ row: range.top, column: range.left });
    const last = cellAddress({ row: range.bottom, column: range.right });
    return first === last ? first : `${first}:${last}`;
}

/** Menu label such as "Sheet1 · B20" or "Sheet1 · A1:C5". */
export function selectionLabel(sheetName: string, range: GridRange): string {
    return `${sheetName} · ${rangeAddress(range)}`;
}

/** Tab-separated text for a range, row by row. Line breaks inside a value become spaces; stops after maxCells cells. */
export function rangeText(range: GridRange, valueAt: (cell: GridCell) => string, maxCells: number): string {
    const lines: string[] = [];
    let count = 0;
    for (let row = range.top; row <= range.bottom && count < maxCells; row++) {
        const values: string[] = [];
        for (let column = range.left; column <= range.right && count < maxCells; column++) {
            values.push(valueAt({ row, column }).slice(0, 512).replace(/[\r\n\t]/g, ' '));
            count++;
        }
        lines.push(values.join('\t'));
    }
    return lines.join('\n');
}

/**
 * Sizes of one axis (rows or columns) in pixels, with prefix sums so position and index convert in O(log n).
 * Indexes past the used range have the default size, so a 1,048,576-row sheet stores only its used rows.
 */
export class GridAxis {
    protected readonly prefix: Float64Array;

    constructor(protected readonly sizes: Float64Array, protected readonly defaultSize: number) {
        this.prefix = new Float64Array(sizes.length + 1);
        for (let index = 0; index < sizes.length; index++) {
            this.prefix[index + 1] = this.prefix[index] + sizes[index];
        }
    }

    /** Number of indexes with an explicit size. */
    get used(): number {
        return this.sizes.length;
    }

    /** Size of a 1-based index; zero for hidden rows and columns. */
    size(index: number): number {
        return index >= 1 && index <= this.sizes.length ? this.sizes[index - 1] : this.defaultSize;
    }

    /** Distance from the start of the axis to the start of a 1-based index. */
    offset(index: number): number {
        const before = Math.max(0, index - 1);
        return before <= this.used
            ? this.prefix[before]
            : this.prefix[this.used] + (before - this.used) * this.defaultSize;
    }

    /** The 1-based index whose span contains a position; hidden indexes are skipped. */
    at(position: number): number {
        const target = Math.max(0, position);
        const used = this.used;
        if (target >= this.prefix[used]) {
            return used + 1 + Math.floor((target - this.prefix[used]) / this.defaultSize);
        }
        // Largest index whose start is not past the position; it has a positive size because the next start is past it.
        let low = 0;
        let high = used - 1;
        while (low < high) {
            const middle = Math.ceil((low + high) / 2);
            if (this.prefix[middle] <= target) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        return low + 1;
    }
}

/** The extent the grid starts with: the used range or the viewport, whichever is larger, plus growth. */
export function initialExtent(used: number, visible: number, growth: number, cap: number): number {
    return Math.min(cap, Math.max(used, visible) + growth);
}

/** Grows the extent once the last visible index comes within `threshold` of its end, like Excel's empty cells. */
export function growExtent(extent: number, lastVisible: number, threshold: number, growth: number, cap: number): number {
    return extent < cap && lastVisible > extent - threshold ? Math.min(cap, extent + growth) : extent;
}

/** Makes sure an index lies inside the extent, for jumps and find results. */
export function extentFor(extent: number, index: number, growth: number, cap: number): number {
    return index <= extent ? extent : Math.min(cap, index + growth);
}

/** Indexes that intersect [start, start + length) in content pixels, widened by the overscan and kept inside the extent. */
export function visibleIndexes(axis: GridAxis, extent: number, start: number, length: number, overscan = GRID_OVERSCAN): GridIndexRange {
    const first = Math.min(extent, axis.at(start));
    const last = Math.min(extent, axis.at(start + Math.max(0, length)));
    return {
        first: Math.max(1, first - overscan),
        last: Math.max(1, Math.min(extent, last + overscan)),
    };
}

const cellKey = (row: number, column: number): string => `${row}:${column}`;

/** Merged blocks of a sheet: the block's top-left cell is drawn at the full size, the other cells of the block are skipped. */
export class GridMerges {
    protected readonly covered = new Set<string>();
    protected readonly masters = new Map<string, GridRange>();

    constructor(readonly boxes: readonly GridRange[]) {
        for (const box of boxes) {
            this.masters.set(cellKey(box.top, box.left), box);
            for (let row = box.top; row <= box.bottom; row++) {
                for (let column = box.left; column <= box.right; column++) {
                    if (row !== box.top || column !== box.left) {
                        this.covered.add(cellKey(row, column));
                    }
                }
            }
        }
    }

    isCovered(cell: GridCell): boolean {
        return this.covered.has(cellKey(cell.row, cell.column));
    }

    masterBox(cell: GridCell): GridRange | undefined {
        return this.masters.get(cellKey(cell.row, cell.column));
    }

    /** Blocks that touch a window. A block that starts above or left of the window is still returned, so it is drawn clipped. */
    intersecting(rows: GridIndexRange, columns: GridIndexRange): GridRange[] {
        return this.boxes.filter(box => box.top <= rows.last && box.bottom >= rows.first
            && box.left <= columns.last && box.right >= columns.first);
    }
}
