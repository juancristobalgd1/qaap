// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { parseSpreadsheetEdit, type SpreadsheetDetail, type SpreadsheetEdit } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { applySpreadsheetEdit, editableWorkbook, formattedNumber, type SheetEdit, spreadsheetDetail } from './spreadsheet-workbook';
import { openWorkbook, saveWorkbook } from './spreadsheet-package';
import { type Sparkline, sparklinesOf } from './spreadsheet-chart';
import { drawSparkline } from './spreadsheet-chart-view';
import { choicesOf, filterRange, lineGroups, plainValue, regionAround } from './spreadsheet-data';
import { createDrawingLayer, drawingAnchor, readNumbers, type ReferenceReader } from './spreadsheet-drawings';
import { highlightOf, noteText, scaleOf } from './spreadsheet-structure';
import { pasteArea, readCells, type SheetClipboard, takeCells } from './spreadsheet-clipboard';
import { localNumber } from './spreadsheet-typing';
import { type EditorHost, installSpreadsheetEditor, installWorkbookPicker, loadNumberStyle, workbookRequest, WorkbookRequestError } from './spreadsheet-editor';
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
/** The same for columns without a width of their own. */
const COLUMN_WIDTH = 104;
const CELL_MIN_HEIGHT = 14;
/** Horizontal padding and border of `.office-grid-cell`. */
const CELL_PADDING_X = 13;
const DEFAULT_ROW_POINTS = 15;
const DEFAULT_COLUMN_WIDTH = 8.43;
const GROW_THRESHOLD_ROWS = 40;
const GROW_THRESHOLD_COLUMNS = 8;
const SCROLL_END_MS = 150;
const MAX_UNDO = 20;
/** How often an open project file is checked for changes made outside this viewer. */
const CHANGE_CHECK_MS = 3000;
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
    const defaultColumn = Math.max(COLUMN_WIDTH, columnPixels(defaultColumnWidth));
    const rowSizes = new Float64Array(usedRows);
    const columnSizes = new Float64Array(usedColumns);
    for (let column = 1; column <= usedColumns; column++) {
        const properties = sheet.columns?.[column - 1];
        columnSizes[column - 1] = properties?.hidden ? 0 : properties?.width === undefined ? defaultColumn : columnPixels(properties.width);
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
        // Excel shows its built-in short date in the reader's own order.
        return !cell.numFmt || /^(?:General|mm-dd-yy)$/i.test(cell.numFmt) ? value.toLocaleDateString(undefined, { timeZone: 'UTC' })
            : formattedNumber(value.getTime() / 86400000 + 25569, cell.numFmt);
    }
    if (value && typeof value === 'object' && 'error' in value) {
        return value.error;
    }
    if (typeof value === 'number') {
        return cell.numFmt ? formattedNumber(value, cell.numFmt) : String(value);
    }
    if (typeof value === 'boolean') {
        return String(value).toUpperCase();
    }
    return typeof value === 'string' && cell.numFmt && /@/.test(cell.numFmt) && cell.numFmt !== '@' ? formattedNumber(value, cell.numFmt) : cell.text;
}

/** A cell's text as people see it: numbers with the separators in use. The agent reads `valueText`. */
function shownText(cell: Cell): string {
    const text = valueText(cell);
    const value = cell.type === ValueType.Formula ? cell.result : cell.value;
    return typeof value === 'number' ? localNumber(text) : text;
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

/** Cells copied in any workbook opened in this viewer. */
let clipboard: SheetClipboard | undefined;

interface SavedVersion { readonly bytes: ArrayBuffer; readonly time: number; readonly change: string }

/** The sheet to show after an edit. */
function targetSheet(edit: SheetEdit, current: string): string {
    switch (edit.op) {
        case 'manage_sheets': case 'sheet': case 'summary': return edit.newName ?? edit.sheet;
        case 'import': return edit.sheet;
        case 'state': return edit.visible ? edit.sheet : current;
        default: return current;
    }
}

startOfficeViewer({
    openPath: async path => { await workbookRequest('open', { path }); },
    async blank(sheet): Promise<ArrayBuffer> {
        const book = new Workbook();
        applySpreadsheetEdit(book, { op: 'create', sheet });
        return saveWorkbook(book);
    },
    async open(file, viewport, controls, workspaceToken, _entries, draft): Promise<OfficeDocument> {
        await loadNumberStyle();
        const opened = await openWorkbook(file);
        const workbook = opened.book;
        const editable = (workspaceToken !== undefined || !!draft) && editableWorkbook(opened.entries);
        /** The project file this workbook saves to by itself. A draft has none until the person saves it with a name. */
        let savesTo = workspaceToken;
        let unsaved = !!draft?.unsaved;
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
        const reader: ReferenceReader = {
            sheet: name => sheets.find(item => item.name.toLowerCase() === name.toLowerCase()) ?? sheets[0].workbook.getWorksheet(name),
            text: (owner, row, column) => {
                const cell = owner.findRow(row)?.findCell(column);
                return cell && cell.type !== ValueType.Null && cell.type !== ValueType.Merge ? shownText(cell) : '';
            },
        };
        const drawings = createDrawingLayer(body, { left: GRID_ROW_HEADER_WIDTH, top: GRID_COLUMN_HEADER_HEIGHT }, reader, {
            editable, unsupported: officeLabels().noChart ?? '', deleteLabel: officeLabels().deleteChart ?? '',
            change: (index, change) => { void enqueue({ op: 'drawing', sheet: sheet.name, index, anchor: change }).catch(() => undefined); },
        });
        /** The first cell of a selection of several, which typing changes. */
        const activeBox = document.createElement('div');
        activeBox.className = 'office-grid-active';
        activeBox.hidden = true;
        const resizeLine = document.createElement('div');
        resizeLine.className = 'office-grid-resize';
        resizeLine.hidden = true;
        body.append(activeBox, resizeLine);
        const selectionBox = document.createElement('div');
        selectionBox.className = 'office-grid-selection';
        selectionBox.hidden = true;
        const fillHandle = document.createElement('i');
        fillHandle.className = 'office-grid-fill-handle';
        fillHandle.hidden = !editable;
        const fillBox = document.createElement('div');
        fillBox.className = 'office-grid-fill';
        fillBox.hidden = true;
        /** Dashed outline of the copied cells, until they change or Escape. */
        const copiedBox = document.createElement('div');
        copiedBox.className = 'office-grid-copied';
        copiedBox.hidden = true;
        const referenceBoxes = document.createElement('div');
        body.append(selectionBox, fillHandle, fillBox, copiedBox, referenceBoxes);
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
        let pointed: GridCell | undefined;
        const closing = new AbortController();
        let filling: { from: GridRange; to: GridRange } | undefined;
        let dragging = false;
        let highlighted: HTMLElement | undefined;
        let frame = 0;
        let scrollTimer: ReturnType<typeof setTimeout> | undefined;
        const cells = new Map<string, HTMLElement>();
        let sparks = new Map<string, Sparkline>();
        let filtered: GridRange | undefined;
        let groups: Record<'row' | 'column', ReturnType<typeof lineGroups>> = { row: [], column: [] };
        let sizing: { axis: 'row' | 'column'; index: number; from: number; size: number; next: number } | undefined;
        let headerDrag: { axis: 'row' | 'column'; from: number } | undefined;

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
        /** Rows and columns up to where the sheet has content, for a selection that reaches its end. */
        const contentRange = (range: GridRange, blank = true): GridRange => ({
            ...range, bottom: range.bottom < SPREADSHEET_MAX_ROWS ? range.bottom : Math.max(range.top, layout.usedRows, blank ? 100 : 1),
            right: range.right < SPREADSHEET_MAX_COLUMNS ? range.right : Math.max(range.left, layout.usedColumns, blank ? 26 : 1),
        });
        const inSelection = (row: number, column: number): boolean => {
            if (!anchor || !active) {
                return false;
            }
            const range = rangeBetween(anchor, active);
            return row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;
        };
        const valueAt = (cell: GridCell): string => {
            const value = sheet.findRow(cell.row)?.findCell(cell.column);
            return value && value.type !== ValueType.Merge ? shownText(value) : '';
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

        const outline = (box: HTMLElement, whole: GridRange): void => {
            const range = { ...whole, bottom: Math.max(whole.top, Math.min(whole.bottom, extentRows)), right: Math.max(whole.left, Math.min(whole.right, extentColumns)) };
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
                const choice = choicesOf(sheet, element.dataset.address!);
                if (value && value.type !== ValueType.Merge) {
                    text.textContent = shownText(value);
                    element.title = value.formula ? `=${value.formula}` : text.textContent;
                    styleCell(element, value);
                    const scale = scaleOf(sheet, value);
                    if (scale?.fill) {
                        element.style.backgroundColor = color(scale.fill);
                        element.style.color = '#171a19';
                    }
                    if (scale?.bar !== undefined) {
                        const paint = `color-mix(in srgb, ${color(scale.color)} 55%, transparent)`;
                        element.style.backgroundImage = `linear-gradient(to right, ${paint} ${(scale.bar * 100).toFixed(1)}%, transparent 0)`;
                    }
                    if (value.hyperlink) {
                        element.title = value.hyperlink;
                    }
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
                if (choice?.checkbox) {
                    const check = document.createElement('i');
                    check.className = 'office-cell-check';
                    check.dataset.checked = String(plainValue(value) === true);
                    check.setAttribute('role', 'checkbox');
                    check.setAttribute('aria-checked', check.dataset.checked);
                    text.replaceChildren(check);
                    element.style.textAlign = value?.alignment?.horizontal ?? 'center';
                } else if (choice) {
                    const arrow = document.createElement('i');
                    arrow.className = 'office-cell-arrow';
                    element.classList.add('office-cell-choice');
                    element.append(arrow);
                }
                const spark = sparks.get(element.dataset.address!);
                if (spark) {
                    text.replaceChildren(drawSparkline(readNumbers(spark.source, reader), spark.column, spark.color, width - CELL_PADDING_X, height - 4));
                }
                if (filtered && cell.row === filtered.top && cell.column >= filtered.left && cell.column <= filtered.right) {
                    const funnel = document.createElement('button');
                    funnel.type = 'button';
                    funnel.className = 'office-cell-filter';
                    funnel.dataset.column = String(cell.column);
                    funnel.title = funnel.ariaLabel = officeLabels().filterBy ?? '';
                    funnel.tabIndex = -1;
                    element.append(funnel);
                }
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
            const rowPositions = (indexes: number[]): GridHeaderPosition[] => indexes.filter(index => layout.rows.size(index) > 0).map(index => ({
                index, offset: layout.rows.offset(index), size: layout.rows.size(index),
            }));
            const columnPositions = (indexes: number[], pinned: boolean): GridHeaderPosition[] => indexes.filter(index => layout.columns.size(index) > 0).map(index => ({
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
            for (const header of panes.columnBand.parentElement!.querySelectorAll<HTMLElement>('.office-grid-column-header, .office-grid-row-header')) {
                // The button that folds a group sits on the line after it.
                const lines = header.classList.contains('office-grid-row-header') ? groups.row : groups.column;
                const fold = lines.find(item => item.last + 1 === Number(header.dataset.index));
                if (fold) {
                    header.dataset.group = fold.folded ? 'folded' : 'open';
                } else {
                    delete header.dataset.group;
                }
            }
            for (const element of cells.values()) {
                setGridFlag(element, 'aria-selected', inSelection(Number(element.dataset.row), Number(element.dataset.column)));
            }
            if (copied && copied.sheet === sheet.name) {
                outline(copiedBox, copied.range);
            } else {
                copiedBox.hidden = true;
            }
            if (range) {
                outline(selectionBox, range);
                const several = range.top !== range.bottom || range.left !== range.right;
                if (several && anchor) {
                    outline(activeBox, layout.merges.masterBox(anchor) ?? rangeBetween(anchor, anchor));
                } else {
                    activeBox.hidden = true;
                }
                selectionBox.classList.toggle('office-grid-selection-range', several);
                fillHandle.hidden = !editable || range.bottom === SPREADSHEET_MAX_ROWS || range.right === SPREADSHEET_MAX_COLUMNS;
                fillHandle.style.left = `${columnLeft(range.left) + layout.columns.offset(range.right + 1) - layout.columns.offset(range.left)}px`;
                fillHandle.style.top = `${rowTop(range.top) + layout.rows.offset(range.bottom + 1) - layout.rows.offset(range.top)}px`;
            } else {
                selectionBox.hidden = fillHandle.hidden = activeBox.hidden = true;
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
            editor.refresh();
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
        let copied: SheetClipboard | undefined;
        /** Copies the cells with their formulas and look for this viewer, and their text for other programs. Cutting moves them when they are pasted. */
        const copySelection = (cut = false): void => {
            if (!anchor || !active) {
                return;
            }
            const range = contentRange(rangeBetween(anchor, active), false);
            const text = rangeText(range, valueAt, Number.MAX_SAFE_INTEGER);
            try {
                copied = clipboard = takeCells(sheet, range, text, cut && editable);
            } catch (error) {
                editor.report(error);
                return;
            }
            void copyText(text).then(() => scroller.focus({ preventScroll: true }));
            renderWindow();
        };
        const forgetCopied = (): void => {
            copied = undefined;
            copiedBox.hidden = true;
        };
        const sameText = (a: string, b: string): boolean => a.replace(/\r\n?/g, '\n').replace(/\n+$/, '') === b.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
        /** Pastes the cells copied here when `text` is theirs (or unknown), and any other text as typed values. */
        const pasteText = async (read: string | ((copiedHere: boolean) => Promise<string | undefined>)): Promise<void> => {
            // The place and the copied cells are the ones of the moment: reading the clipboard can wait for the person's permission.
            const [target, on, held] = [selected(), sheet.name, clipboard];
            const text = typeof read === 'string' ? read : await read(!!held);
            const own = held && (text === undefined || sameText(text, held.text)) ? held : undefined;
            const source = own ? { ...own, cut: own.cut && own === copied } : text ? readCells(text) : undefined;
            if (!source) {
                throw new Error('There is nothing to paste.');
            }
            await enqueue({ op: 'paste', sheet: on, target, source });
            if (source.cut && clipboard === held) {
                clipboard = undefined;
            }
            if (sheet.name === on) {
                selectRange(pasteArea(target, source));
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
            headerDrag = undefined;
            clearInterval(autoScroll);
            autoScroll = undefined;
            const size = sizing;
            sizing = undefined;
            resizeLine.hidden = true;
            if (size && event.type === 'pointerup' && size.next !== size.size) {
                const range = anchor && active ? rangeBetween(anchor, active) : undefined;
                const [first, last] = !range ? [size.index, size.index] : size.axis === 'row' ? [range.top, range.bottom] : [range.left, range.right];
                const full = range && (size.axis === 'row' ? range.right === SPREADSHEET_MAX_COLUMNS : range.bottom === SPREADSHEET_MAX_ROWS);
                const several = full && size.index >= first && size.index <= last && last - first < 1000;
                void enqueue({ op: 'size', sheet: sheet.name, axis: size.axis, first: several ? first : size.index, last: several ? last : size.index, pixels: size.next }).catch(() => undefined);
            }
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
            sparks = new Map(sparklinesOf(sheet).map(item => [item.cell, item]));
            filtered = filterRange(sheet);
            groups = { row: lineGroups(sheet, 'row'), column: lineGroups(sheet, 'column') };
            body.classList.toggle('office-no-gridlines', sheet.views?.[0]?.showGridLines === false);
            if (!preserve) {
                drawings.deselect();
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
            drawings.render(sheet, layout.rows, layout.columns);
            editor.refresh();
        };

        const setUnsaved = (value: boolean): void => {
            unsaved = value;
            draft?.changed(value);
        };
        const savePath = async (path: string): Promise<void> => {
            // After the edits in progress. The Save panel shows its own errors, so they are not reported again here.
            const result = pending.then(async () => {
                const token = savesTo ?? draft?.token;
                const bytes = saved;
                await workbookRequest('save-as', { token, path, bytes });
                savesTo = token;
                draft?.saved(path.split('/').pop()!, bytes);
                setUnsaved(false);
                editor.refresh();
            });
            pending = result.catch(() => undefined);
            await result;
        };
        let pending: Promise<void> = Promise.resolve();
        let disposed = false;
        const undone: SavedVersion[] = [];
        const done: SavedVersion[] = [];
        let version: Omit<SavedVersion, 'bytes'> = { time: Date.now(), change: 'open' };
        /** Saves a finished workbook to the project, then shows it. */
        const publish = async (candidate: Workbook, bytes: ArrayBuffer, target: string, history: SavedVersion[], change: Omit<SavedVersion, 'bytes'>): Promise<void> => {
            if (disposed) {
                throw new Error('The active workbook changed.');
            }
            if (savesTo !== undefined) {
                await workbookRequest('save', { token: savesTo, bytes });
            } else {
                setUnsaved(true);
            }
            history.push({ bytes: saved, ...version });
            version = change;
            history.splice(0, history.length - MAX_UNDO);
            saved = bytes;
            if (disposed) {
                return;
            }
            showBook(candidate, target);
            editor.status.textContent = '';
        };
        const showBook = (candidate: Workbook, target: string): void => {
            const previous = sheet.name;
            sheets = candidate.worksheets.filter(item => item.state === 'visible');
            chooser.replaceChildren(...sheets.map(item => new Option(item.name, String(item.id))));
            chooser.selectedIndex = Math.max(0, sheets.findIndex(item => item.name === target));
            showSheet(sheets[chooser.selectedIndex].name === previous);
        };
        /** Takes the file as it is now when something else changed it. The previous version stays in the history, so it can be undone. */
        const catchUp = async (): Promise<void> => {
            const bytes = savesTo === undefined || disposed ? undefined : await workbookRequest('latest', { token: savesTo });
            if (!(bytes instanceof ArrayBuffer) || disposed) {
                return;
            }
            const [now, before] = [new Uint8Array(bytes), new Uint8Array(saved)];
            if (now.length !== before.length || now.some((value, index) => value !== before[index])) {
                const next = await openWorkbook(bytes);
                if (!next.book.worksheets.some(item => item.state === 'visible')) {
                    return;
                }
                if (editable !== editableWorkbook(next.entries)) {
                    await workbookRequest('reload', { token: savesTo });
                    return;
                }
                done.push({ bytes: saved, ...version });
                done.splice(0, done.length - MAX_UNDO);
                undone.length = 0;
                version = { time: Date.now(), change: 'outside' };
                saved = bytes;
                forgetCopied();
                showBook(next.book, sheet.name);
                editor.report(editor.texts.refreshed);
            }
            await workbookRequest('accept', { token: savesTo });
        };
        const travel = async (redo: boolean): Promise<void> => {
            const [from, to] = redo ? [undone, done] : [done, undone];
            const entry = editable ? from.pop() : undefined;
            if (!entry) {
                return;
            }
            const { bytes, ...change } = entry;
            try {
                const { book: candidate } = await openWorkbook(bytes);
                await publish(candidate, bytes, sheet.name, to, change);
            } catch (error) {
                from.push(entry);
                throw error;
            }
        };
        const commit = async (edit: SheetEdit): Promise<void> => {
            if (!editable || disposed) {
                throw new Error('This workbook is read-only.');
            }
            editor.status.textContent = '';
            const { book: candidate } = await openWorkbook(saved);
            applySpreadsheetEdit(candidate, edit);
            const bytes = await saveWorkbook(candidate);
            if (edit.op !== 'format_cells') {
                forgetCopied();
            }
            await publish(candidate, bytes, targetSheet(edit, sheet.name), done, { time: Date.now(), change: edit.op });
            undone.length = 0;
        };
        const queue = (work: () => Promise<void>): Promise<void> => {
            const result = pending.then(work);
            pending = result.catch(error => { editor.report(error); });
            return result;
        };
        const enqueue = (edit: SheetEdit): Promise<void> => queue(() => commit(edit).catch(async error => {
            if (!(error instanceof WorkbookRequestError) || error.reason !== 'changed') {
                throw error;
            }
            // Something else changed the file: take that version and make the edit on it.
            await catchUp();
            await commit(edit);
        }));
        let checking = false;
        const checkTimer = setInterval(() => {
            // Not over a menu, a form, a cell being typed in or a drag.
            if (checking || savesTo === undefined || dragging || filling || sizing || headerDrag || document.querySelector('.office-sheet-menu, .office-cell-entry')
                || document.activeElement instanceof HTMLInputElement) {
                return;
            }
            checking = true;
            const check = pending.then(catchUp);
            pending = check.catch(() => undefined);
            void pending.finally(() => { checking = false; });
        }, CHANGE_CHECK_MS);
        const selectedCell = (): GridCell => anchor ?? { row: 1, column: 1 };
        const selected = (): GridRange => rangeBetween(selectedCell(), active ?? selectedCell());
        const editorHost: EditorHost = {
            sheet: () => sheet, active: selectedCell, range: () => contentRange(selected()), selection: selected,
            select: cell => select(cell, false, true), selectRange: range => selectRange(range), show: name => showNamed(name), book: () => sheet.workbook,
            region: () => regionAround(sheet, contentRange(selected(), false)), text: shownText, element: () => cells.get(keyOf(selectedCell().row, selectedCell().column)),
            edit: enqueue, undo: redo => queue(() => travel(redo)).catch(() => undefined), copy: cut => copySelection(cut), paste: pasteText,
            draft: () => savesTo === undefined && editable, saveAs: savePath, repaint: () => showSheet(true),
            place: range => {
                const left = Math.max(0, layout.columns.offset(range.left));
                return drawingAnchor({ left, top: layout.rows.offset(range.bottom + 2), width: Math.min(460, Math.max(300, scroller.clientWidth - 90)), height: 260 }, layout.rows, layout.columns);
            },
            selectLines: (axis, first, last) => selectLines(axis, first, last), lineSize: (axis, index) => axis === 'row' ? layout.rows.size(index) : layout.columns.size(index),
            removeDrawing: () => drawings.remove(),
            showDrawing: position => reveal({ row: position.toRow, column: position.fromColumn }),
            fit: (axis, first, last) => {
                if (axis === 'row') {
                    void enqueue({ op: 'size', sheet: sheet.name, axis, first, last, pixels: 0 }).catch(() => undefined);
                    return;
                }
                const pen = document.createElement('canvas').getContext('2d')!;
                for (let index = first; index <= Math.min(last, first + 50); index++) {
                    let widest = 30;
                    for (let row = 1; row <= Math.min(sheet.rowCount, 5000); row++) {
                        const cell = sheet.findRow(row)?.findCell(index);
                        if (cell && !cell.isMerged && !cell.alignment?.wrapText && (sheet.findRow(row)!.actualCellCount > 1 || typeof plainValue(cell) === 'number')) {
                            pen.font = `${cell.font?.bold ? '700 ' : ''}${(cell.font?.size ?? 11) * FONT_PIXELS_PER_POINT}px system-ui, sans-serif`;
                            widest = Math.max(widest, pen.measureText(shownText(cell)).width + CELL_PADDING_X + 6);
                        }
                    }
                    void enqueue({ op: 'size', sheet: sheet.name, axis, first: index, last: index, pixels: Math.min(600, widest) }).catch(() => undefined);
                }
            },
            history: () => [...done.map((entry, index) => ({ time: entry.time, change: entry.change, steps: done.length - index })), { ...version, steps: 0 }].reverse(),
            restore: steps => queue(async () => {
                const entry = done[done.length - steps];
                if (entry) {
                    const { book: candidate } = await openWorkbook(entry.bytes);
                    await publish(candidate, entry.bytes, sheet.name, done, { time: Date.now(), change: 'restore' });
                    undone.length = 0;
                }
            }).catch(() => undefined),
            ask: question => {
                const range = selected();
                const target = cells.get(keyOf(selectedCell().row, selectedCell().column)) ?? selectionBox;
                actions.ask(target, selectionLabel(sheet.name, range), rangeText(contentRange(range, false), valueAt, MAX_CONTEXT_CELLS), question);
            },
            projectRequest: (action, fields) => workbookRequest(action, { ...fields, token: savesTo ?? draft?.token }),
            openLink: url => { void workbookRequest('open-link', { url }).catch(() => undefined); },
            path: async () => String(await workbookRequest('path', { token: savesTo })),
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
        };
        const editor = installSpreadsheetEditor(viewport, scroller, chooser, editorHost, editable);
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
        const HEADERS = '.office-grid-column-header, .office-grid-row-header';
        const headerAt = (event: PointerEvent | MouseEvent): { axis: 'row' | 'column'; index: number; edge?: number } | undefined => {
            const header = event.target instanceof Element ? event.target.closest<HTMLElement>(HEADERS) : undefined;
            if (!header) {
                return undefined;
            }
            const axis = header.classList.contains('office-grid-row-header') ? 'row' as const : 'column' as const;
            const index = Number(header.dataset.index);
            const rect = header.getBoundingClientRect();
            const [position, size] = axis === 'row' ? [event.clientY - rect.top, rect.height] : [event.clientX - rect.left, rect.width];
            return { axis, index, ...(!editable ? {} : size - position <= 5 ? { edge: index } : position <= 4 && index > 1 ? { edge: index - 1 } : {}) };
        };
        const selectLines = (axis: 'row' | 'column', from: number, to: number): void => {
            anchor = axis === 'row' ? { row: from, column: 1 } : { row: 1, column: from };
            active = axis === 'row' ? { row: to, column: SPREADSHEET_MAX_COLUMNS } : { row: SPREADSHEET_MAX_ROWS, column: to };
            dismissed = !asking;
            renderWindow();
            editor.refresh();
        };
        const selectAll = (): void => {
            anchor = { row: 1, column: 1 };
            active = { row: SPREADSHEET_MAX_ROWS, column: SPREADSHEET_MAX_COLUMNS };
            dismissed = true;
            actions.hide();
            renderWindow();
            editor.refresh();
        };
        const selectRange = (range: GridRange): void => {
            anchor = { row: range.top, column: range.left };
            active = { row: range.bottom, column: range.right };
            dismissed = !asking;
            reveal(anchor);
            renderWindow();
            editor.refresh();
        };
        const showNamed = (name: string): void => {
            const index = sheets.findIndex(item => item.name.toLowerCase() === name.toLowerCase());
            if (index >= 0 && sheets[index] !== sheet) {
                chooser.selectedIndex = index;
                showSheet();
            }
        };
        scroller.addEventListener('pointermove', event => {
            if (!sizing && !headerDrag) {
                const header = headerAt(event);
                scroller.style.cursor = header?.edge === undefined ? '' : header.axis === 'row' ? 'row-resize' : 'col-resize';
            }
        });
        scroller.addEventListener('dblclick', event => {
            if (event.target === fillHandle && editable) {
                // Down to the end of the data beside it, as in Excel.
                const from = selected();
                let bottom = from.bottom;
                for (const column of [from.left - 1, from.right + 1]) {
                    let row = from.bottom;
                    while (column > 0 && row < SPREADSHEET_MAX_ROWS && hasValue(sheet, { row: row + 1, column })) {
                        row++;
                    }
                    bottom = Math.max(bottom, row);
                }
                if (bottom > from.bottom) {
                    const to = { ...from, bottom };
                    void enqueue({ op: 'fill', sheet: sheet.name, from, to }).then(() => selectRange(to), () => undefined);
                }
                return;
            }
            const header = headerAt(event);
            if (header?.edge !== undefined) {
                editorHost.fit(header.axis, header.edge, header.edge);
            }
        });
        scroller.addEventListener('contextmenu', event => {
            const cell = cellAt(event.target);
            const header = headerAt(event);
            if (!cell && !header) {
                return;
            }
            event.preventDefault();
            const range = selected();
            const everything = range.right === SPREADSHEET_MAX_COLUMNS && range.bottom === SPREADSHEET_MAX_ROWS;
            if (header && (everything || !(header.axis === 'row' ? range.right === SPREADSHEET_MAX_COLUMNS && header.index >= range.top && header.index <= range.bottom
                : range.bottom === SPREADSHEET_MAX_ROWS && header.index >= range.left && header.index <= range.right))) {
                selectLines(header.axis, header.index, header.index);
            } else if (cell && !inSelection(cell.row, cell.column)) {
                select(cell, false);
            }
            editor.contextMenu(event.clientX, event.clientY);
        });
        scroller.addEventListener('pointerdown', event => {
            if (event.button !== 0) {
                return;
            }
            drawings.deselect();
            const element = event.target instanceof Element ? event.target : undefined;
            const header = headerAt(event);
            if (header) {
                event.preventDefault();
                const fold = element?.closest<HTMLElement>('[data-group]') && event.clientX - element.getBoundingClientRect().left <= 17
                    ? groups[header.axis].find(item => item.last + 1 === header.index) : undefined;
                if (fold && editable) {
                    void enqueue({ op: 'hide', sheet: sheet.name, axis: header.axis, first: fold.first, last: fold.last, hidden: !fold.folded }).catch(() => undefined);
                    return;
                }
                if (header.edge !== undefined) {
                    const size = header.axis === 'row' ? layout.rows.size(header.edge) : layout.columns.size(header.edge);
                    sizing = { axis: header.axis, index: header.edge, from: header.axis === 'row' ? event.clientY : event.clientX, size, next: size };
                    return;
                }
                if (editor.point(header.axis === 'row' ? { top: header.index, bottom: header.index, left: 1, right: layout.usedColumns || 1 }
                    : { top: 1, bottom: layout.usedRows || 1, left: header.index, right: header.index }, true)) {
                    return;
                }
                scroller.focus({ preventScroll: true });
                const start = event.shiftKey && anchor ? header.axis === 'row' ? anchor.row : anchor.column : header.index;
                headerDrag = { axis: header.axis, from: start };
                selectLines(header.axis, start, header.index);
                return;
            }
            if (element?.closest('.office-grid-corner')) {
                event.preventDefault();
                scroller.focus({ preventScroll: true });
                selectAll();
                return;
            }
            const funnel = element?.closest<HTMLElement>('.office-cell-filter');
            if (funnel) {
                event.preventDefault();
                editor.filterMenu(funnel, Number(funnel.dataset.column));
                return;
            }
            if (event.target === fillHandle && editable) {
                event.preventDefault();
                const from = selected();
                filling = { from, to: from };
                return;
            }
            const cell = cellAt(event.target);
            if (cell && editable && element?.closest('.office-cell-check') && !event.shiftKey) {
                event.preventDefault();
                scroller.focus({ preventScroll: true });
                select(cell, false);
                editor.toggleCheck();
                return;
            }
            if (cell && editable && element?.closest('.office-cell-arrow')) {
                event.preventDefault();
                select(cell, false);
                editor.choiceMenu(element.closest<HTMLElement>('.office-grid-cell')!);
                return;
            }
            if (cell && (event.metaKey || event.ctrlKey)) {
                const url = sheet.findRow(cell.row)?.findCell(cell.column)?.hyperlink;
                if (url) {
                    editorHost.openLink(url);
                }
            }
            if (cell && editor.point(rangeBetween(cell, cell), true)) {
                // Keeps the focus in the formula being typed.
                event.preventDefault();
                pointing = pointed = cell;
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
        /** A drag held past an edge keeps scrolling and selecting. */
        let autoScroll: ReturnType<typeof setInterval> | undefined;
        window.addEventListener('pointermove', event => {
            clearInterval(autoScroll);
            autoScroll = undefined;
            if (!dragging && !filling && !pointing) {
                return;
            }
            const box = scroller.getBoundingClientRect();
            const past = (position: number, from: number, to: number): number => position < from ? -1 : position > to ? 1 : 0;
            const down = past(event.clientY, box.top + GRID_COLUMN_HEADER_HEIGHT, box.top + scroller.clientHeight - 4);
            const across = past(event.clientX, box.left + GRID_ROW_HEADER_WIDTH, box.left + scroller.clientWidth - 4);
            if (!down && !across) {
                return;
            }
            autoScroll = setInterval(() => {
                const current = filling ? { row: down < 0 ? filling.to.top : filling.to.bottom, column: across < 0 ? filling.to.left : filling.to.right } : pointed ?? active;
                const next = current && step(current, down, across);
                if (!next) {
                    return;
                }
                if (filling) {
                    filling.to = fillTarget(filling.from, next);
                    outline(fillBox, filling.to);
                    reveal(next);
                } else if (pointing) {
                    pointed = next;
                    editor.point(rangeBetween(pointing, next), false);
                    reveal(next);
                } else {
                    select(next, true, true);
                }
            }, 60);
        }, { signal: closing.signal });
        scroller.addEventListener('pointermove', event => {
            if (sizing) {
                sizing.next = Math.max(sizing.axis === 'row' ? 12 : 24, sizing.size + (sizing.axis === 'row' ? event.clientY : event.clientX) - sizing.from);
                const at = (sizing.axis === 'row' ? rowTop(sizing.index) : columnLeft(sizing.index)) + sizing.next;
                resizeLine.dataset.axis = sizing.axis;
                resizeLine.style.cssText = sizing.axis === 'row' ? `top:${at}px;left:${scroller.scrollLeft}px;width:${scroller.clientWidth}px` : `left:${at}px;top:${scroller.scrollTop}px;height:${scroller.clientHeight}px`;
                resizeLine.hidden = false;
                return;
            }
            if (headerDrag) {
                const header = headerAt(event);
                const over = cellAt(event.target);
                const index = header?.axis === headerDrag.axis ? header.index : headerDrag.axis === 'row' ? over?.row : over?.column;
                if (index !== undefined) {
                    selectLines(headerDrag.axis, headerDrag.from, index);
                }
                return;
            }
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
                    pointed = cell;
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
            if ((event.key === 'Delete' || event.key === 'Backspace') && drawings.remove()) {
                event.preventDefault();
            } else if (modifier && event.key.toLowerCase() === 'a') {
                event.preventDefault();
                selectAll();
            } else if (event.key === 'Escape') {
                drawings.deselect();
                dismissed = true;
                actions.hide();
                forgetCopied();
            } else if (event.key === 'Tab') {
                const next = step(anchor ?? current, 0, event.shiftKey ? -1 : 1);
                if (next) {
                    event.preventDefault();
                    select(next, false, true);
                }
            } else if ((event.key === 'c' || event.key === 'C') && modifier) {
                event.preventDefault();
                copySelection();
            } else if (modifier && event.key.toLowerCase() === 's') {
                event.preventDefault();
                editor.save();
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
            get reload(): OfficeDocument['reload'] {
                return savesTo === undefined ? undefined : async () => {
                    await pending;
                    await workbookRequest('reload', { token: savesTo });
                };
            },
            unsaved: () => unsaved ? saved : undefined,
            workspacePath: async () => savesTo === undefined ? undefined : String(await workbookRequest('path', { token: savesTo })),
            edit: async args => {
                if (!editable) {
                    throw new Error('This workbook is read-only. Files with pivot tables, macros or external links cannot be safely rewritten.');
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
                    const position = selectedCell();
                    const reference = officeAgentCellReference(position.row, position.column);
                    return { sheet: sheet.name, cell: reference, label: `${sheet.name}!${reference}` };
                },
                counts: () => ({ sheets: sheets.length, editable }),
                selection: () => {
                    const range = contentRange(selected(), false);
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
                                && results.length < MAX_FIND_RESULTS && `${shownText(cell)}\n${valueText(cell)}`.toLowerCase().includes(query)) {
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
                closing.abort();
                clearInterval(checkTimer);
                clearInterval(autoScroll);
                cancelAnimationFrame(frame);
                clearTimeout(scrollTimer);
                resize.disconnect();
                window.removeEventListener('pointerup', endDrag);
                window.removeEventListener('pointercancel', endDrag);
                editor.dispose();
                drawings.dispose();
                actions.dispose();
                viewport.replaceChildren();
            },
        };
    },
});

installWorkbookPicker();
