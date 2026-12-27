// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { parseSpreadsheetEdit, type SpreadsheetDetail, type SpreadsheetEdit } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { applySpreadsheetEdit, editableWorkbook, formattedNumber, loadSpreadsheet, spreadsheetDetail } from './spreadsheet-workbook';
import { highlightOf, noteText, type SpreadsheetUserEdit } from './spreadsheet-structure';
import { installSpreadsheetEditor, installWorkbookPicker, workbookRequest } from './spreadsheet-editor';
import { type Border, type Cell, type Row, ValueType, Workbook, type Worksheet } from 'exceljs';
import {
    cellAddress, extentFor, GridAxis, GridCell, GridIndexRange, GridMerges, GridRange, GRID_COLUMN_HEADER_HEIGHT,
    fillTarget, GRID_GROW_COLUMNS, GRID_GROW_ROWS, GRID_ROW_HEADER_WIDTH, growExtent, initialExtent, mergedFrame, parseRange, rangeAddress, rangeBetween, rangeText, spillWidth,
    SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS, selectionLabel, visibleIndexes,
} from './spreadsheet-grid';
import { copyText, createOfficeSelection } from './office-selection';
import {
    clearGridHeaders, createGridPanes, GridHeaderPosition, GridPanes, gridCellPane, setGridFlag, sizeGridPanes, syncGridHeaders,
} from './spreadsheet-panes';
import { QAAP_AGENT_OFFICE_READ_MAX_CELLS, type QaapAgentOfficeGotoRequest } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { officeAgentCellPosition, officeAgentCellReference, officeAgentRect, type OfficeAgentRead } from './office-agent';
import { MAX_FIND_RESULTS, OfficeDocument, OfficeMatch, officeLabels, startOfficeViewer } from './viewer';

const MAX_CONTEXT_CELLS = 400;
/** Rows without a height of their own are drawn a little taller than Excel's 20 px, so the sheet reads well in a narrow panel. */
const ROW_HEIGHT = 28;
const CELL_MIN_HEIGHT = 14;
/** Horizontal padding and border of `.office-grid-cell`. */
const CELL_PADDING_X = 13;
const DEFAULT_ROW_POINTS = 15;
const DEFAULT_COLUMN_WIDTH = 8.43;
const GROW_THRESHOLD_ROWS = 40;
const GROW_THRESHOLD_COLUMNS = 8;
const SCROLL_END_MS = 150;
const MAX_UNDO = 20;
const MAX_FITTED_ROW = 180;
const pixelsPerPoint = 96 / 72;
/** The default 11 pt font is drawn at 13 px, the size of the viewer's own text. */
const FONT_PIXELS_PER_POINT = 13 / 11;

/** Everything the grid needs about one sheet, computed once: sizes as prefix sums, merges and frozen panes. */
interface SheetLayout {
    readonly rows: GridAxis;
    readonly columns: GridAxis;
    readonly merges: GridMerges;
    readonly frozenRows: number;
    readonly frozenColumns: number;
    readonly usedRows: number;
    readonly usedColumns: number;
    readonly defaultRow: number;
    readonly defaultColumn: number;
}

function columnPixels(width: number): number {
    return Math.min(1000, Math.max(12, width * 7 + 13));
}

/** Height a row without one of its own needs for its wrapped or large text. Widths are estimated, so no layout is forced. */
function fittedRow(row: Row | undefined, columns: Float64Array, merges: readonly GridRange[]): number {
    let height = 0;
    row?.eachCell((cell, column) => {
        const size = (cell.font?.size ?? 11) * FONT_PIXELS_PER_POINT;
        const wraps = !!cell.alignment?.wrapText;
        if (cell.type === ValueType.Merge || (!wraps && size <= 14)) {
            return;
        }
        const merge = merges.find(box => box.top === row.number && box.left === column);
        if (merge && merge.bottom !== merge.top) {
            return;
        }
        const width = columns.subarray(column - 1, merge?.right ?? column).reduce((sum, value) => sum + value, 0) - CELL_PADDING_X;
        const perLine = Math.max(1, Math.floor(width / (size * (cell.font?.bold ? 0.6 : 0.55))));
        let lines = 1;
        if (wraps) {
            lines = 0;
            for (const paragraph of valueText(cell).split('\n')) {
                let used = 0;
                lines++;
                for (const word of paragraph.split(' ')) {
                    if (used && used + 1 + word.length > perLine) {
                        lines++;
                        used = 0;
                    }
                    used += (used ? 1 : 0) + word.length;
                    lines += Math.ceil(used / perLine) - 1;
                    used = used > perLine ? used % perLine : used;
                }
            }
        }
        height = Math.max(height, lines * size * 1.15 + 8);
    });
    return Math.min(MAX_FITTED_ROW, height);
}

function layoutOf(sheet: Worksheet): SheetLayout {
    const usedRows = Math.min(SPREADSHEET_MAX_ROWS, sheet.rowCount);
    const usedColumns = Math.min(SPREADSHEET_MAX_COLUMNS, Math.max(sheet.columnCount, sheet.columns?.length ?? 0));
    const defaultRowPoints = sheet.properties.defaultRowHeight ?? DEFAULT_ROW_POINTS;
    const defaultRow = Math.max(ROW_HEIGHT, defaultRowPoints * pixelsPerPoint);
    const defaultColumnWidth = sheet.properties.defaultColWidth ?? DEFAULT_COLUMN_WIDTH;
    const defaultColumn = columnPixels(defaultColumnWidth);
    const rowSizes = new Float64Array(usedRows);
    const columnSizes = new Float64Array(usedColumns);
    for (let column = 1; column <= usedColumns; column++) {
        const properties = sheet.columns?.[column - 1];
        columnSizes[column - 1] = properties?.hidden ? 0 : columnPixels(properties?.width ?? defaultColumnWidth);
    }
    // exceljs keeps merges in a private map; the public model getter would rebuild every row of the sheet.
    const merged = (sheet as unknown as { _merges?: Record<string, { range: string }> })._merges ?? {};
    const boxes = Object.values(merged)
        .map(merge => parseRange(merge.range))
        .filter((box): box is GridRange => box !== undefined);
    for (let row = 1; row <= usedRows; row++) {
        const data = sheet.findRow(row);
        rowSizes[row - 1] = data?.hidden ? 0 : Math.max(CELL_MIN_HEIGHT, data?.height === undefined ? Math.max(defaultRow, fittedRow(data, columnSizes, boxes))
            : data.height >= DEFAULT_ROW_POINTS ? Math.max(ROW_HEIGHT, data.height * pixelsPerPoint) : data.height * pixelsPerPoint);
    }
    // exceljs types the frozen split on a different view shape than the normal one; read both split counts through one type.
    const frozen = sheet.views?.find(view => view.state === 'frozen') as { xSplit?: number; ySplit?: number } | undefined;
    return {
        rows: new GridAxis(rowSizes, defaultRow),
        columns: new GridAxis(columnSizes, defaultColumn),
        merges: new GridMerges(boxes),
        frozenRows: Math.min(usedRows, Math.max(0, frozen?.ySplit ?? 0)),
        frozenColumns: Math.min(usedColumns, Math.max(0, frozen?.xSplit ?? 0)),
        usedRows,
        usedColumns,
        defaultRow,
        defaultColumn,
    };
}

function color(argb: string | undefined): string {
    return argb && /^(?:[\da-f]{2})?[\da-f]{6}$/i.test(argb) ? `#${argb.slice(-6)}` : '';
}

const ALIGN_ITEMS: Readonly<Record<string, string>> = { top: 'flex-start', middle: 'center', bottom: 'flex-end', distributed: 'center', justify: 'flex-start' };

function styleCell(cell: HTMLElement, value: Cell): void {
    const { alignment, fill, font } = value;
    if (fill?.type === 'pattern' && fill.pattern === 'solid') {
        cell.style.backgroundColor = color(fill.fgColor?.argb);
        if (cell.style.backgroundColor) {
            cell.style.color = '#171a19';
        }
    }
    if (font) {
        cell.style.fontWeight = font.bold ? '700' : '';
        cell.style.fontStyle = font.italic ? 'italic' : '';
        cell.style.textDecoration = [font.underline && font.underline !== 'none' ? 'underline' : '', font.strike ? 'line-through' : ''].join(' ');
        if (font.size !== undefined && font.size > 0 && font.size <= 120) {
            cell.style.fontSize = `${font.size * FONT_PIXELS_PER_POINT}px`;
        }
        const fontColor = color(font.color?.argb);
        if (fontColor) {
            cell.style.color = fontColor;
        }
    }
    if (alignment?.horizontal) {
        const { horizontal } = alignment;
        cell.style.textAlign = horizontal === 'centerContinuous' ? 'center' : horizontal;
    } else if (value.effectiveType === ValueType.Number) {
        cell.style.textAlign = 'end';
    }
    if (alignment?.vertical) {
        cell.style.alignItems = ALIGN_ITEMS[alignment.vertical] ?? 'center';
    }
    if (alignment?.wrapText) {
        cell.style.whiteSpace = 'pre-wrap';
    }
}

/** Whether a value may run over the empty cells to its right: left-aligned, unwrapped text. Numbers and errors never do. */
function spills(cell: Cell): boolean {
    const horizontal = cell.alignment?.horizontal;
    return (cell.effectiveType === ValueType.String || cell.effectiveType === ValueType.RichText || cell.effectiveType === ValueType.Hyperlink)
        && !cell.alignment?.wrapText && (!horizontal || horizontal === 'left' || horizontal === 'general' as string);
}

const BORDER_WIDTHS: Readonly<Record<string, number>> = { medium: 2, thick: 3, double: 3, mediumDashed: 2, mediumDashDot: 2, mediumDashDotDot: 2 };

/**
 * The right and bottom borders take the place of the grid lines. The top and left ones belong to the cells above and
 * before, so they are drawn inside this cell only when those cells have none of their own.
 */
function styleBorders(element: HTMLElement, cell: Cell, above: Cell | undefined, before: Cell | undefined): void {
    const { top, right, bottom, left } = cell.border ?? {};
    const paint = (side: Partial<Border>): string => color(side.color?.argb) || 'var(--office-text)';
    if (right?.style) {
        element.style.borderInlineEndColor = paint(right);
    }
    if (bottom?.style) {
        element.style.borderBottomColor = paint(bottom);
    }
    const sides = [
        [top?.style && above?.border?.bottom?.style ? undefined : top, 0, 1, 0], [left?.style && before?.border?.right?.style ? undefined : left, 1, 0, 0],
        [right, -1, 0, 1], [bottom, 0, -1, 1],
    ] as const;
    element.style.boxShadow = sides.flatMap(([side, x, y, drawn]) => {
        const width = side?.style ? (BORDER_WIDTHS[side.style] ?? 1) - drawn : 0;
        return side && width > 0 ? [`inset ${x * width}px ${y * width}px 0 0 ${paint(side)}`] : [];
    }).join(', ');
}

function valueText(cell: Cell): string {
    const value = cell.type === ValueType.Formula ? cell.result : cell.value;
    if (value instanceof Date) {
        return value.toLocaleDateString(undefined, { timeZone: 'UTC' });
    }
    if (value && typeof value === 'object' && 'error' in value) {
        return value.error;
    }
    if (typeof value === 'number') {
        return cell.numFmt ? formattedNumber(value, cell.numFmt) : String(value);
    }
    return cell.text;
}

const keyOf = (row: number, column: number): string => `${row}:${column}`;

/** The 1-based indexes of one axis: the frozen ones first, then the window, without repeats. */
function indexList(frozen: number, window: GridIndexRange): number[] {
    const list: number[] = [];
    for (let index = 1; index <= frozen; index++) {
        list.push(index);
    }
    for (let index = Math.max(window.first, frozen + 1); index <= window.last; index++) {
        list.push(index);
    }
    return list;
}

function hasValue(sheet: Worksheet, cell: GridCell): boolean {
    const value = sheet.findRow(cell.row)?.findCell(cell.column);
    return !!value && value.type !== ValueType.Null && value.type !== ValueType.Merge;
}

// ExcelJS declares ArrayBuffer but its browser bundle returns a Buffer view.
async function workbookBytes(book: Workbook): Promise<ArrayBuffer> {
    return new Uint8Array(await book.xlsx.writeBuffer()).buffer;
}

startOfficeViewer({
    async blank(sheet): Promise<ArrayBuffer> {
        const book = new Workbook();
        applySpreadsheetEdit(book, { op: 'create', sheet });
        return workbookBytes(book);
    },
    async open(file, viewport, controls, workspaceToken, entries): Promise<OfficeDocument> {
        const workbook = await loadSpreadsheet(file, entries ?? []);
        const editable = workspaceToken !== undefined && !!entries && editableWorkbook(entries, workbook);
        let hidden = false;
        if (!editable && entries?.some(name => /^xl\/(?:charts|drawings)\//i.test(name))) {
            hidden = true;
        }
        let saved = file;
        let sheets = workbook.worksheets.filter(sheet => sheet.state === 'visible');
        if (!sheets.length) {
            throw new Error('No worksheets found');
        }
        const chooser = document.createElement('select');
        chooser.setAttribute('aria-label', officeLabels().sheets ?? '');
        for (const sheet of sheets) {
            chooser.add(new Option(sheet.name, String(sheet.id)));
        }
        chooser.hidden = true;
        controls.append(chooser);

        // The scroller is the only scrolling element; the sheet is sized to the extent so the scrollbars cover all of it.
        const scroller = document.createElement('div');
        scroller.className = 'office-sheet-scroll';
        scroller.tabIndex = 0;
        scroller.setAttribute('role', 'grid');
        const body = document.createElement('div');
        body.className = 'office-grid-body';
        // The pinned bands are sticky, so headers and frozen panes never move from script while the sheet scrolls.
        const panes: GridPanes = createGridPanes(body);
        const selectionBox = document.createElement('div');
        selectionBox.className = 'office-grid-selection';
        selectionBox.hidden = true;
        const fillHandle = document.createElement('i');
        fillHandle.className = 'office-grid-fill-handle';
        fillHandle.hidden = !editable;
        const fillBox = document.createElement('div');
        fillBox.className = 'office-grid-fill';
        fillBox.hidden = true;
        const referenceBoxes = document.createElement('div');
        body.append(selectionBox, fillHandle, fillBox, referenceBoxes);
        scroller.append(body);
        viewport.append(scroller);
        const actions = createOfficeSelection(viewport, scroller, { variant: 'grid' });

        const layouts = new WeakMap<Worksheet, SheetLayout>();
        const layoutFor = (target: Worksheet): SheetLayout => {
            let cached = layouts.get(target);
            if (!cached) {
                cached = layoutOf(target);
                layouts.set(target, cached);
            }
            return cached;
        };
        let sheet = sheets[0];
        let layout = layoutFor(sheet);
        let extentRows = 0;
        let extentColumns = 0;
        let anchor: GridCell | undefined;
        let active: GridCell | undefined;
        let dismissed = false;
        let asking = false;
        let pointing: GridCell | undefined;
        let filling: { from: GridRange; to: GridRange } | undefined;
        let dragging = false;
        let highlighted: HTMLElement | undefined;
        let frame = 0;
        let scrollTimer: ReturnType<typeof setTimeout> | undefined;
        const cells = new Map<string, HTMLElement>();

        /** Where a body cell sits inside its pane. Each pane's origin is its flow position, so the offsets are local to it. */
        const localPosition = (cell: GridCell): { left: number; top: number } => {
            const pinnedRow = cell.row <= layout.frozenRows;
            const pinnedColumn = cell.column <= layout.frozenColumns;
            const left = pinnedColumn ? layout.columns.offset(cell.column) : GRID_ROW_HEADER_WIDTH + layout.columns.offset(cell.column);
            if (pinnedRow) {
                return { left, top: layout.rows.offset(cell.row) };
            }
            // Frozen columns start under the frozen rows, so their origin is lower by the frozen height.
            const frozenHeight = layout.rows.offset(layout.frozenRows + 1);
            return { left, top: pinnedColumn ? layout.rows.offset(cell.row) - frozenHeight : GRID_COLUMN_HEADER_HEIGHT + layout.rows.offset(cell.row) };
        };
        /** Selection outline only: it stays in sheet coordinates and follows the scroll for frozen rows and columns. */
        const rowTop = (row: number): number => (row <= layout.frozenRows ? scroller.scrollTop : 0) + GRID_COLUMN_HEADER_HEIGHT + layout.rows.offset(row);
        const columnLeft = (column: number): number => (column <= layout.frozenColumns ? scroller.scrollLeft : 0) + GRID_ROW_HEADER_WIDTH + layout.columns.offset(column);
        const inSelection = (row: number, column: number): boolean => {
            if (!anchor || !active) {
                return false;
            }
            const range = rangeBetween(anchor, active);
            return row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;
        };
        const valueAt = (cell: GridCell): string => {
            const value = sheet.findRow(cell.row)?.findCell(cell.column);
            return value && value.type !== ValueType.Merge ? valueText(value) : '';
        };

        const updateSpacer = (): void => {
            sizeGridPanes(panes, {
                width: GRID_ROW_HEADER_WIDTH + layout.columns.offset(extentColumns + 1),
                height: GRID_COLUMN_HEADER_HEIGHT + layout.rows.offset(extentRows + 1),
                frozenWidth: layout.columns.offset(layout.frozenColumns + 1),
                frozenHeight: layout.rows.offset(layout.frozenRows + 1),
            });
        };
        /** Grows the extent while the visible edge comes near it, so empty cells keep appearing like Excel's. */
        const growToView = (): void => {
            const bottom = layout.rows.at(Math.max(0, scroller.scrollTop - GRID_COLUMN_HEADER_HEIGHT) + scroller.clientHeight);
            const right = layout.columns.at(Math.max(0, scroller.scrollLeft - GRID_ROW_HEADER_WIDTH) + scroller.clientWidth);
            const beforeRows = extentRows;
            const beforeColumns = extentColumns;
            let nextRows = growExtent(extentRows, bottom, GROW_THRESHOLD_ROWS, GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS);
            while (nextRows !== extentRows) {
                extentRows = nextRows;
                nextRows = growExtent(extentRows, bottom, GROW_THRESHOLD_ROWS, GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS);
            }
            let nextColumns = growExtent(extentColumns, right, GROW_THRESHOLD_COLUMNS, GRID_GROW_COLUMNS, SPREADSHEET_MAX_COLUMNS);
            while (nextColumns !== extentColumns) {
                extentColumns = nextColumns;
                nextColumns = growExtent(extentColumns, right, GROW_THRESHOLD_COLUMNS, GRID_GROW_COLUMNS, SPREADSHEET_MAX_COLUMNS);
            }
            if (extentRows !== beforeRows || extentColumns !== beforeColumns) {
                updateSpacer();
            }
        };

        const outline = (box: HTMLElement, range: GridRange): void => {
            box.hidden = false;
            box.style.left = `${columnLeft(range.left)}px`;
            box.style.top = `${rowTop(range.top)}px`;
            box.style.width = `${layout.columns.offset(range.right + 1) - layout.columns.offset(range.left)}px`;
            box.style.height = `${layout.rows.offset(range.bottom + 1) - layout.rows.offset(range.top)}px`;
        };
        /** Creates, moves and removes the DOM for the current window. Called on every scroll frame and selection change. */
        const renderWindow = (): void => {
            editor.sync();
            growToView();
            const rowWindow = visibleIndexes(layout.rows, extentRows, Math.max(0, scroller.scrollTop - GRID_COLUMN_HEADER_HEIGHT), scroller.clientHeight);
            const columnWindow = visibleIndexes(layout.columns, extentColumns, Math.max(0, scroller.scrollLeft - GRID_ROW_HEADER_WIDTH), scroller.clientWidth);
            const rowList = indexList(layout.frozenRows, rowWindow);
            const columnList = indexList(layout.frozenColumns, columnWindow);

            // Merged blocks that touch the window are drawn from their top-left cell, even when that cell is above the window.
            const wanted = new Map<string, { cell: GridCell; box?: GridRange }>();
            for (const row of rowList) {
                for (const column of columnList) {
                    const cell = { row, column };
                    if (!layout.merges.isCovered(cell)) {
                        wanted.set(keyOf(row, column), { cell, box: layout.merges.masterBox(cell) });
                    }
                }
            }
            for (const box of layout.merges.intersecting(rowWindow, columnWindow)) {
                wanted.set(keyOf(box.top, box.left), { cell: { row: box.top, column: box.left }, box });
            }
            for (const [key, element] of cells) {
                if (!wanted.has(key)) {
                    element.remove();
                    cells.delete(key);
                }
            }
            for (const [key, { cell, box }] of wanted) {
                if (layout.rows.size(cell.row) === 0 || layout.columns.size(cell.column) === 0) {
                    continue;
                }
                const block = box ?? { top: cell.row, left: cell.column, bottom: cell.row, right: cell.column };
                const { width, height } = mergedFrame(block, rowWindow, columnWindow, layout.rows, layout.columns);
                const existing = cells.get(key);
                if (existing) {
                    // A merged master is one element cut at the window's edge, so it is resized when the window moves past that edge.
                    if (box && width > 0 && height > 0) {
                        existing.style.width = `${width}px`;
                        existing.style.height = `${height}px`;
                    }
                    continue;
                }
                if (width <= 0 || height <= 0) {
                    continue;
                }
                const element = document.createElement('div');
                element.className = 'office-grid-cell';
                element.setAttribute('role', 'gridcell');
                element.dataset.row = String(cell.row);
                element.dataset.column = String(cell.column);
                element.dataset.address = cellAddress(cell);
                const value = sheet.findRow(cell.row)?.findCell(cell.column);
                const text = document.createElement('span');
                if (value && value.type !== ValueType.Merge) {
                    text.textContent = valueText(value);
                    element.title = value.formula ? `=${value.formula}` : text.textContent;
                    styleCell(element, value);
                    const highlight = highlightOf(sheet, value);
                    if (highlight?.fill) {
                        element.style.backgroundColor = color(highlight.fill);
                        element.style.color = color(highlight.color) || '#171a19';
                    }
                    if (value.font?.size && value.font.size * FONT_PIXELS_PER_POINT * 1.15 > height - 3) {
                        element.style.fontSize = `${Math.max(9, (height - 3) / 1.15)}px`;
                    }
                }
                if (value && !box && spills(value)) {
                    // Every used column counts, not only the drawn ones: the cell stays when the window scrolls sideways.
                    const last = cell.column <= layout.frozenColumns ? layout.frozenColumns : Math.max(layout.usedColumns, columnWindow.last);
                    const extra = spillWidth(cell.column, last, layout.columns, column => {
                        const next = sheet.findRow(cell.row)?.findCell(column);
                        return !next || next.type === ValueType.Null;
                    });
                    if (extra > 0) {
                        element.classList.add('office-grid-spill');
                        text.style.maxWidth = `${width + extra - CELL_PADDING_X}px`;
                        const next = sheet.findRow(cell.row)?.findCell(cell.column + 1);
                        const paint = (item: Cell | undefined): string => item?.fill?.type === 'pattern' && item.fill.pattern === 'solid' ? color(item.fill.fgColor?.argb) : '';
                        // The text hides the grid lines it crosses, unless the cells it covers have another fill.
                        if (paint(value) === paint(next) && !value.alignment?.vertical) {
                            text.style.background = paint(value) || 'var(--office-cell)';
                            text.style.lineHeight = `${height - 1}px`;
                        }
                    }
                }
                element.append(text);
                if (value) {
                    styleBorders(element, value, sheet.findRow(cell.row - 1)?.findCell(cell.column), cell.column > 1 ? sheet.findRow(cell.row)?.findCell(cell.column - 1) : undefined);
                    const note = noteText(value);
                    if (note) {
                        element.classList.add('office-grid-note');
                        element.title = note;
                    }
                }
                const position = localPosition(cell);
                element.style.width = `${width}px`;
                element.style.height = `${height}px`;
                element.style.left = `${position.left}px`;
                element.style.top = `${position.top}px`;
                cells.set(key, element);
                gridCellPane(panes, cell.row <= layout.frozenRows, cell.column <= layout.frozenColumns).append(element);
            }

            // Headers live in the bands and are placed once, at their offsets; a scroll only adds or removes the window's cells.
            const range = anchor && active ? rangeBetween(anchor, active) : undefined;
            const rowPositions = (indexes: number[]): GridHeaderPosition[] => indexes.map(index => ({
                index, offset: layout.rows.offset(index), size: layout.rows.size(index),
            }));
            const columnPositions = (indexes: number[], pinned: boolean): GridHeaderPosition[] => indexes.map(index => ({
                index,
                offset: pinned ? layout.columns.offset(index) : GRID_ROW_HEADER_WIDTH + layout.columns.offset(index),
                size: layout.columns.size(index),
            }));
            const rowsPinned = rowList.filter(row => row <= layout.frozenRows);
            const rowsScrolled = rowList.filter(row => row > layout.frozenRows);
            const columnsPinned = columnList.filter(column => column <= layout.frozenColumns);
            const columnsScrolled = columnList.filter(column => column > layout.frozenColumns);
            syncGridHeaders(panes.frozenRowHeaders, 'row', rowPositions(rowsPinned), index => !!range && index >= range.top && index <= range.bottom);
            syncGridHeaders(panes.rowBand, 'row', rowPositions(rowsScrolled), index => !!range && index >= range.top && index <= range.bottom);
            syncGridHeaders(panes.frozenColumnHeaders, 'column', columnPositions(columnsPinned, true), index => !!range && index >= range.left && index <= range.right);
            syncGridHeaders(panes.columnBand, 'column', columnPositions(columnsScrolled, false), index => !!range && index >= range.left && index <= range.right);
            for (const element of cells.values()) {
                setGridFlag(element, 'aria-selected', inSelection(Number(element.dataset.row), Number(element.dataset.column)));
            }
            if (range) {
                outline(selectionBox, range);
                fillHandle.hidden = !editable;
                fillHandle.style.left = `${columnLeft(range.left) + layout.columns.offset(range.right + 1) - layout.columns.offset(range.left)}px`;
                fillHandle.style.top = `${rowTop(range.top) + layout.rows.offset(range.bottom + 1) - layout.rows.offset(range.top)}px`;
            } else {
                selectionBox.hidden = fillHandle.hidden = true;
            }
        };
        const showMenu = (): void => {
            if (!anchor || !active || dismissed) {
                actions.hide();
                return;
            }
            const range = rangeBetween(anchor, active);
            actions.show(selectionBox, selectionLabel(sheet.name, range), rangeText(range, valueAt, MAX_CONTEXT_CELLS));
        };
        const reveal = (cell: GridCell): void => {
            extentRows = extentFor(extentRows, cell.row, GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS);
            extentColumns = extentFor(extentColumns, cell.column, GRID_GROW_COLUMNS, SPREADSHEET_MAX_COLUMNS);
            updateSpacer();
            if (cell.row > layout.frozenRows) {
                const top = GRID_COLUMN_HEADER_HEIGHT + layout.rows.offset(cell.row);
                const bottom = top + layout.rows.size(cell.row);
                if (top < scroller.scrollTop + GRID_COLUMN_HEADER_HEIGHT) {
                    scroller.scrollTop = top - GRID_COLUMN_HEADER_HEIGHT;
                } else if (bottom > scroller.scrollTop + scroller.clientHeight) {
                    scroller.scrollTop = bottom - scroller.clientHeight;
                }
            }
            if (cell.column > layout.frozenColumns) {
                const left = GRID_ROW_HEADER_WIDTH + layout.columns.offset(cell.column);
                const right = left + layout.columns.size(cell.column);
                if (left < scroller.scrollLeft + GRID_ROW_HEADER_WIDTH) {
                    scroller.scrollLeft = left - GRID_ROW_HEADER_WIDTH;
                } else if (right > scroller.scrollLeft + scroller.clientWidth) {
                    scroller.scrollLeft = right - scroller.clientWidth;
                }
            }
        };
        const select = (cell: GridCell, extend: boolean, shouldReveal = false): void => {
            anchor = extend && anchor ? anchor : cell;
            active = cell;
            dismissed = !asking;
            if (shouldReveal) {
                reveal(cell);
            }
            renderWindow();
            showMenu();
        };
        /** Moves by whole cells, skipping hidden rows and columns; undefined past the sheet limits. */
        const step = (cell: GridCell, rowDelta: number, columnDelta: number): GridCell | undefined => {
            let row = cell.row + rowDelta;
            let column = cell.column + columnDelta;
            while (rowDelta && row >= 1 && row <= SPREADSHEET_MAX_ROWS && layout.rows.size(row) === 0) {
                row += rowDelta;
            }
            while (columnDelta && column >= 1 && column <= SPREADSHEET_MAX_COLUMNS && layout.columns.size(column) === 0) {
                column += columnDelta;
            }
            return row < 1 || row > SPREADSHEET_MAX_ROWS || column < 1 || column > SPREADSHEET_MAX_COLUMNS ? undefined : { row, column };
        };
        /** Ctrl/Cmd+arrow: like Excel, stop at the edge of the filled block, or at the next filled cell, or at the sheet limit. */
        const edge = (cell: GridCell, rowDelta: number, columnDelta: number): GridCell => {
            const next = step(cell, rowDelta, columnDelta);
            if (!next) {
                return cell;
            }
            if (hasValue(sheet, cell) && hasValue(sheet, next)) {
                let current = next;
                for (let following = step(current, rowDelta, columnDelta); following && hasValue(sheet, following); following = step(current, rowDelta, columnDelta)) {
                    current = following;
                }
                return current;
            }
            let current = next;
            while (!hasValue(sheet, current)) {
                const following = step(current, rowDelta, columnDelta);
                if (!following) {
                    break;
                }
                current = following;
            }
            return current;
        };
        const cellAt = (target: EventTarget | null): GridCell | undefined => {
            const element = target instanceof Element ? target.closest<HTMLElement>('.office-grid-cell') : null;
            return element ? { row: Number(element.dataset.row), column: Number(element.dataset.column) } : undefined;
        };
        const copySelection = (): void => {
            if (anchor && active) {
                void copyText(rangeText(rangeBetween(anchor, active), valueAt, Number.MAX_SAFE_INTEGER));
            }
        };
        const onScrollEnd = (): void => {
            clearTimeout(scrollTimer);
            // The menu hides when scrolling starts; it comes back once scrolling stops, if the selection is still in view.
            scrollTimer = setTimeout(() => {
                if (active && !actions.visible() && !dismissed) {
                    showMenu();
                }
            }, SCROLL_END_MS);
        };
        const endDrag = (event: PointerEvent): void => {
            dragging = false;
            pointing = undefined;
            const drag = filling;
            filling = undefined;
            fillBox.hidden = true;
            if (drag && event.type === 'pointerup' && rangeAddress(drag.to) !== rangeAddress(drag.from)) {
                anchor = { row: drag.to.top, column: drag.to.left };
                active = { row: drag.to.bottom, column: drag.to.right };
                void enqueue({ op: 'fill', sheet: sheet.name, ...drag }).catch(() => undefined);
            }
        };

        const showSheet = (preserve = false): void => {
            editor.renderTabs();
            sheet = sheets[chooser.selectedIndex];
            layout = layoutFor(sheet);
            if (!preserve) {
                anchor = active = { row: 1, column: 1 };
            }
            dismissed = !asking;
            highlighted = undefined;
            actions.hide();
            for (const element of cells.values()) {
                element.remove();
            }
            cells.clear();
            clearGridHeaders(panes);
            scroller.setAttribute('aria-label', sheet.name);
            extentRows = Math.max(preserve ? extentRows : 0,
                initialExtent(layout.usedRows, Math.ceil(scroller.clientHeight / layout.defaultRow), GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS));
            extentColumns = Math.max(preserve ? extentColumns : 0,
                initialExtent(layout.usedColumns, Math.ceil(scroller.clientWidth / layout.defaultColumn), GRID_GROW_COLUMNS, SPREADSHEET_MAX_COLUMNS));
            updateSpacer();
            if (!preserve) {
                scroller.scrollTo(0, 0);
            }
            renderWindow();
        };

        let pending: Promise<void> = Promise.resolve();
        let disposed = false;
        const undone: ArrayBuffer[] = [];
        const done: ArrayBuffer[] = [];
        /** Saves a finished workbook to the project, then shows it. */
        const publish = async (candidate: Workbook, bytes: ArrayBuffer, target: string, history: ArrayBuffer[]): Promise<void> => {
            if (disposed) {
                throw new Error('The active workbook changed.');
            }
            await workbookRequest('save', { token: workspaceToken, bytes });
            history.push(saved);
            history.splice(0, history.length - MAX_UNDO);
            saved = bytes;
            if (disposed) {
                return;
            }
            const previous = sheet.name;
            sheets = candidate.worksheets.filter(item => item.state === 'visible');
            chooser.replaceChildren(...sheets.map(item => new Option(item.name, String(item.id))));
            chooser.selectedIndex = Math.max(0, sheets.findIndex(item => item.name === target));
            showSheet(target === previous);
            editor.status.textContent = '';
        };
        const travel = async (redo: boolean): Promise<void> => {
            const [from, to] = redo ? [undone, done] : [done, undone];
            const bytes = from.pop();
            if (!bytes || !editable) {
                return;
            }
            try {
                const candidate = new Workbook();
                await candidate.xlsx.load(bytes);
                await publish(candidate, bytes, sheet.name, to);
            } catch (error) {
                from.push(bytes);
                throw error;
            }
        };
        const commit = async (edit: SpreadsheetEdit | SpreadsheetUserEdit): Promise<void> => {
            if (!editable || disposed) {
                throw new Error('This workbook is read-only.');
            }
            editor.status.textContent = '';
            const candidate = new Workbook();
            await candidate.xlsx.load(saved);
            applySpreadsheetEdit(candidate, edit);
            const bytes = await workbookBytes(candidate);
            await publish(candidate, bytes, edit.op === 'manage_sheets' || edit.op === 'sheet' ? edit.newName ?? edit.sheet : sheet.name, done);
            undone.length = 0;
        };
        const queue = (work: () => Promise<void>): Promise<void> => {
            const result = pending.then(work);
            pending = result.catch(() => { editor.status.textContent = officeLabels().saveFailed ?? ''; });
            return result;
        };
        const enqueue = (edit: SpreadsheetEdit | SpreadsheetUserEdit): Promise<void> => queue(() => commit(edit));
        const selectedCell = (): GridCell => active ?? { row: 1, column: 1 };
        const editor = installSpreadsheetEditor(viewport, scroller, chooser, {
            sheet: () => sheet, active: selectedCell, range: () => rangeBetween(anchor ?? selectedCell(), selectedCell()),
            select: cell => select(cell, false, true), element: () => cells.get(keyOf(selectedCell().row, selectedCell().column)),
            edit: enqueue, undo: redo => queue(() => travel(redo)).catch(() => undefined), copy: () => copySelection(),
            toggleAsk: () => {
                asking = !asking;
                dismissed = !asking;
                showMenu();
                return asking;
            },
            hideMenu: () => { dismissed = true; actions.hide(); },
            mark: references => {
                referenceBoxes.replaceChildren(...references.map(({ range, color: index }) => {
                    const box = document.createElement('div');
                    box.className = 'office-grid-reference';
                    box.dataset.reference = String(index);
                    outline(box, range);
                    return box;
                }));
            },
            download: () => {
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob([saved], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
                link.download = document.getElementById('office-filename')?.textContent || 'workbook.xlsx';
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 60000);
            },
        }, editable);
        if (hidden) {
            editor.status.textContent = [officeLabels().viewOnly, officeLabels().drawings].join(' · ');
        }
        chooser.addEventListener('change', () => showSheet());
        scroller.addEventListener('scroll', () => {
            if (!frame) {
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    renderWindow();
                });
            }
            onScrollEnd();
        }, { passive: true });
        scroller.addEventListener('pointerdown', event => {
            if (event.button !== 0) {
                return;
            }
            if (event.target === fillHandle && editable) {
                event.preventDefault();
                const from = rangeBetween(anchor ?? selectedCell(), selectedCell());
                filling = { from, to: from };
                return;
            }
            const cell = cellAt(event.target);
            if (cell && editor.point(rangeBetween(cell, cell), true)) {
                // Keeps the focus in the formula being typed.
                event.preventDefault();
                pointing = cell;
                return;
            }
            if (!cell) {
                actions.hide();
                return;
            }
            dragging = true;
            scroller.focus({ preventScroll: true });
            select(cell, event.shiftKey);
        });
        scroller.addEventListener('pointermove', event => {
            if (filling) {
                const over = cellAt(event.target);
                if (over) {
                    filling.to = fillTarget(filling.from, over);
                    outline(fillBox, filling.to);
                }
                return;
            }
            const cell = dragging || pointing ? cellAt(event.target) : undefined;
            if (pointing) {
                if (cell) {
                    editor.point(rangeBetween(pointing, cell), false);
                }
                return;
            }
            if (cell && (cell.row !== active?.row || cell.column !== active?.column)) {
                select(cell, true);
            }
        });
        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);
        scroller.addEventListener('keydown', event => {
            const current = active ?? { row: 1, column: 1 };
            const page = Math.max(1, Math.floor((scroller.clientHeight - GRID_COLUMN_HEADER_HEIGHT) / layout.defaultRow));
            const direct: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
            const modifier = event.metaKey || event.ctrlKey;
            if (event.key === 'Escape') {
                dismissed = true;
                actions.hide();
            } else if ((event.key === 'c' || event.key === 'C') && modifier) {
                event.preventDefault();
                copySelection();
            } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                select(current, event.shiftKey, true);
            } else if (Object.hasOwn(direct, event.key)) {
                event.preventDefault();
                const [rowDelta, columnDelta] = direct[event.key];
                const next = modifier ? edge(current, rowDelta, columnDelta) : step(current, rowDelta, columnDelta) ?? current;
                select(next, event.shiftKey, true);
            } else if (event.key === 'PageDown' || event.key === 'PageUp') {
                event.preventDefault();
                const delta = event.key === 'PageDown' ? page : -page;
                const row = Math.min(SPREADSHEET_MAX_ROWS, Math.max(1, current.row + delta));
                const next = step({ row, column: current.column }, 0, 0) ?? current;
                select(next, event.shiftKey, true);
            } else if (event.key === 'Home') {
                event.preventDefault();
                select(modifier ? { row: 1, column: 1 } : { row: current.row, column: 1 }, event.shiftKey, true);
            } else if (event.key === 'End') {
                event.preventDefault();
                select(modifier
                    ? { row: Math.max(1, sheet.rowCount), column: Math.max(1, layout.usedColumns) }
                    : { row: current.row, column: Math.max(1, layout.usedColumns) }, event.shiftKey, true);
            }
        });
        const resize = new ResizeObserver(() => renderWindow());
        resize.observe(scroller);
        showSheet();
        /** The value of one cell as the agent reads it: tabs and line breaks flattened, so the TSV keeps its shape. */
        const cellValue = (worksheet: Worksheet, row: number, column: number): string => {
            const cell = worksheet.findRow(row)?.findCell(column);
            return cell && cell.type !== ValueType.Null && cell.type !== ValueType.Merge ? valueText(cell).replace(/[\t\r\n]+/g, ' ') : '';
        };
        const sheetNamed = (name: string): Worksheet | undefined => sheets.find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
        return {
            reload: workspaceToken === undefined ? undefined : async () => {
                await pending;
                await workbookRequest('reload', { token: workspaceToken });
            },
            edit: async args => {
                if (!editable) {
                    throw new Error('This workbook is read-only. Files with drawings, charts or protection cannot be safely rewritten.');
                }
                // A cell the person is typing in stays open: its text is written to its own cell and sheet when they finish.
                if (!args.request || typeof args.request !== 'object') {
                    throw new Error('Invalid workbook edit.');
                }
                const edit = parseSpreadsheetEdit(args.op as SpreadsheetEdit['op'], args.request as Record<string, unknown>);
                if (!edit || edit.op === 'create') {
                    throw new Error('Invalid workbook edit.');
                }
                await enqueue(edit);
            },
            agent: {
                location: () => {
                    const position = active ?? { row: 1, column: 1 };
                    const reference = officeAgentCellReference(position.row, position.column);
                    return { sheet: sheet.name, cell: reference, label: `${sheet.name}!${reference}` };
                },
                counts: () => ({ sheets: sheets.length, editable }),
                selection: () => {
                    const range = rangeBetween(anchor ?? selectedCell(), selectedCell());
                    return { label: selectionLabel(sheet.name, range), text: rangeText(range, valueAt, MAX_CONTEXT_CELLS) };
                },
                read: async (range): Promise<OfficeAgentRead> => {
                    await pending;
                    if (range && range.kind !== 'cells') {
                        throw new Error('A spreadsheet is read by cells: use "Sheet1!A1:D20".');
                    }
                    const target = range?.kind === 'cells' && range.sheet ? sheetNamed(range.sheet) : sheet;
                    if (!target) {
                        throw new Error(`There is no sheet named ${range?.kind === 'cells' ? range.sheet : ''}.`);
                    }
                    const first = range?.kind === 'cells' ? officeAgentCellPosition(range.first) : { row: 1, column: 1 };
                    const last = range?.kind === 'cells'
                        ? officeAgentCellPosition(range.last)
                        : { row: Math.max(1, target.rowCount), column: Math.max(1, target.columnCount) };
                    const top = Math.min(first.row, last.row);
                    const bottom = Math.max(first.row, last.row);
                    const left = Math.min(first.column, last.column);
                    const right = Math.max(first.column, last.column);
                    const lines: string[] = [];
                    const details: SpreadsheetDetail[] = [];
                    let cells = 0;
                    let truncated = false;
                    for (let row = top; row <= bottom && !truncated; row++) {
                        const values: string[] = [];
                        for (let column = left; column <= right; column++) {
                            if (cells >= QAAP_AGENT_OFFICE_READ_MAX_CELLS) {
                                truncated = true;
                                break;
                            }
                            cells++;
                            const data = target.findRow(row)?.findCell(column);
                            details.push(data ? spreadsheetDetail(data) : { address: officeAgentCellReference(row, column), value: null });
                            values.push(cellValue(target, row, column));
                        }
                        if (values.length) {
                            lines.push(values.join('\t'));
                        }
                    }
                    return { cells: details, tsv: lines.join('\n'), truncated };
                },
                goto: async (target: QaapAgentOfficeGotoRequest) => {
                    if (target.page !== undefined || target.slide !== undefined) {
                        throw new Error('A spreadsheet moves by sheet and cell: use "sheet" or "cell".');
                    }
                    if (target.sheet !== undefined) {
                        const named = sheetNamed(target.sheet);
                        const index = named ? sheets.indexOf(named) : -1;
                        if (index < 0) {
                            throw new Error(`There is no sheet named ${target.sheet}.`);
                        }
                        chooser.selectedIndex = index;
                        showSheet();
                    }
                    if (target.cell === undefined) {
                        return officeAgentRect(scroller);
                    }
                    const position = officeAgentCellPosition(target.cell);
                    const cell = { row: position.row, column: position.column };
                    anchor = cell;
                    active = cell;
                    // Like a find match: the cell is selected and the menu stays away, so the agent's cursor is the only motion.
                    dismissed = true;
                    actions.hide();
                    reveal(cell);
                    renderWindow();
                    const element = cells.get(keyOf(position.row, position.column));
                    return element ? officeAgentRect(element) : undefined;
                },
                viewRect: () => officeAgentRect(scroller),
                matchRect: () => (highlighted ? officeAgentRect(highlighted) : undefined),
            },
            find(query): OfficeMatch[] {
                const results: OfficeMatch[] = [];
                sheets.forEach((candidate, sheetIndex) => {
                    candidate.eachRow(row => {
                        if (row.hidden || results.length >= MAX_FIND_RESULTS) {
                            return;
                        }
                        row.eachCell(cell => {
                            const { col: column } = cell.fullAddress;
                            if (cell.type !== ValueType.Merge && !candidate.columns?.[column - 1]?.hidden
                                && results.length < MAX_FIND_RESULTS && valueText(cell).toLowerCase().includes(query)) {
                                results.push(() => {
                                    if (sheet !== candidate) {
                                        chooser.selectedIndex = sheetIndex;
                                        showSheet();
                                    }
                                    highlighted?.classList.remove('office-cell-match');
                                    highlighted = undefined;
                                    // A match selects its cell without opening the menu, so the find bar keeps focus.
                                    const target = { row: row.number, column };
                                    anchor = active = target;
                                    dismissed = true;
                                    actions.hide();
                                    reveal(target);
                                    renderWindow();
                                    highlighted = cells.get(keyOf(target.row, target.column));
                                    highlighted?.classList.add('office-cell-match');
                                });
                            }
                        });
                    });
                });
                return results;
            },
            clearMatch(): void {
                highlighted?.classList.remove('office-cell-match');
                highlighted = undefined;
            },
            dispose: () => {
                disposed = true;
                cancelAnimationFrame(frame);
                clearTimeout(scrollTimer);
                resize.disconnect();
                window.removeEventListener('pointerup', endDrag);
                window.removeEventListener('pointercancel', endDrag);
                editor.dispose();
                actions.dispose();
                viewport.replaceChildren();
            },
        };
    },
});

installWorkbookPicker();
