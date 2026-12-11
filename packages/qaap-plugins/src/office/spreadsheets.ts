// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, ValueType, Workbook, type Worksheet } from 'exceljs';
import {
    cellAddress, clipBox, extentFor, GridAxis, GridCell, GridIndexRange, GridMerges, GridRange, GRID_COLUMN_HEADER_HEIGHT,
    GRID_GROW_COLUMNS, GRID_GROW_ROWS, GRID_ROW_HEADER_WIDTH, growExtent, initialExtent, parseRange, rangeBetween, rangeText,
    SPREADSHEET_MAX_COLUMNS, SPREADSHEET_MAX_ROWS, selectionLabel, visibleIndexes, columnLabel,
} from './spreadsheet-grid';
import { copyText, createOfficeSelection } from './office-selection';
import { MAX_FIND_RESULTS, OfficeMatch, officeLabels, startOfficeViewer } from './viewer';

const MAX_CONTEXT_CELLS = 400;
const CELL_MIN_HEIGHT = 14;
const DEFAULT_ROW_POINTS = 15;
const DEFAULT_COLUMN_WIDTH = 8.43;
const GROW_THRESHOLD_ROWS = 40;
const GROW_THRESHOLD_COLUMNS = 8;
const SCROLL_END_MS = 150;
const pixelsPerPoint = 96 / 72;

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
    return Math.min(1000, Math.max(12, width * 7 + 5));
}

function layoutOf(sheet: Worksheet): SheetLayout {
    const usedRows = Math.min(SPREADSHEET_MAX_ROWS, sheet.rowCount);
    const usedColumns = Math.min(SPREADSHEET_MAX_COLUMNS, Math.max(sheet.columnCount, sheet.columns?.length ?? 0));
    const defaultRowPoints = sheet.properties.defaultRowHeight ?? DEFAULT_ROW_POINTS;
    const defaultRow = Math.max(CELL_MIN_HEIGHT, defaultRowPoints * pixelsPerPoint);
    const defaultColumnWidth = sheet.properties.defaultColWidth ?? DEFAULT_COLUMN_WIDTH;
    const defaultColumn = columnPixels(defaultColumnWidth);
    const rowSizes = new Float64Array(usedRows);
    for (let row = 1; row <= usedRows; row++) {
        const data = sheet.findRow(row);
        rowSizes[row - 1] = data?.hidden ? 0 : Math.max(CELL_MIN_HEIGHT, (data?.height ?? defaultRowPoints) * pixelsPerPoint);
    }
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
            cell.style.fontSize = `${font.size}pt`;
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
        cell.style.alignItems = ALIGN_ITEMS[alignment.vertical] ?? 'flex-end';
    }
    if (alignment?.wrapText) {
        cell.style.whiteSpace = 'pre-wrap';
    }
}

function valueText(cell: Cell): string {
    const value = cell.type === ValueType.Formula ? cell.result : cell.value;
    if (value instanceof Date) {
        return value.toLocaleDateString(undefined, { timeZone: 'UTC' });
    }
    if (typeof value === 'number' && cell.numFmt && /^[0#,]+(?:\.[0#]+)?%?$/.test(cell.numFmt)) {
        const format = cell.numFmt;
        const decimal = (format.split('.')[1]?.replace('%', '') ?? '').slice(0, 20);
        return new Intl.NumberFormat(undefined, {
            style: format.endsWith('%') ? 'percent' : 'decimal',
            useGrouping: format.includes(','),
            minimumFractionDigits: decimal.replace(/#/g, '').length,
            maximumFractionDigits: decimal.length,
        }).format(value);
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

startOfficeViewer({
    async open(file, viewport, controls) {
        const workbook = new Workbook();
        await workbook.xlsx.load(file);
        const sheets = workbook.worksheets.filter(sheet => sheet.state === 'visible');
        if (!sheets.length) {
            throw new Error('No worksheets found');
        }
        const chooser = document.createElement('select');
        chooser.setAttribute('aria-label', officeLabels().sheets ?? '');
        for (const sheet of sheets) {
            chooser.add(new Option(sheet.name, String(sheet.id)));
        }
        chooser.hidden = sheets.length === 1;
        controls.append(chooser);

        // The scroller is the only scrolling element; the spacer is sized to the extent so the scrollbars cover all of it.
        const scroller = document.createElement('div');
        scroller.className = 'office-sheet-scroll';
        scroller.tabIndex = 0;
        scroller.setAttribute('role', 'grid');
        const body = document.createElement('div');
        body.className = 'office-grid-body';
        const selectionBox = document.createElement('div');
        selectionBox.className = 'office-grid-selection';
        selectionBox.hidden = true;
        const corner = document.createElement('div');
        corner.className = 'office-grid-corner';
        body.append(selectionBox, corner);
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
        let dragging = false;
        let highlighted: HTMLElement | undefined;
        let frame = 0;
        let scrollTimer: ReturnType<typeof setTimeout> | undefined;
        const cells = new Map<string, HTMLElement>();
        const headers = new Map<string, HTMLElement>();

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
            body.style.width = `${GRID_ROW_HEADER_WIDTH + layout.columns.offset(extentColumns + 1)}px`;
            body.style.height = `${GRID_COLUMN_HEADER_HEIGHT + layout.rows.offset(extentRows + 1)}px`;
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

        /** Creates, moves and removes the DOM for the current window. Called on every scroll frame and selection change. */
        const renderWindow = (): void => {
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
                if (cells.has(key) || layout.rows.size(cell.row) === 0 || layout.columns.size(cell.column) === 0) {
                    continue;
                }
                const bottom = box ? clipBox(box, rowWindow, columnWindow).bottom : cell.row;
                const right = box ? clipBox(box, rowWindow, columnWindow).right : cell.column;
                const width = layout.columns.offset(right + 1) - layout.columns.offset(cell.column);
                const height = layout.rows.offset(bottom + 1) - layout.rows.offset(cell.row);
                if (width <= 0 || height <= 0) {
                    continue;
                }
                const element = document.createElement('div');
                const pinnedRow = cell.row <= layout.frozenRows;
                const pinnedColumn = cell.column <= layout.frozenColumns;
                element.className = ['office-grid-cell', pinnedRow || pinnedColumn ? 'office-grid-frozen' : '', pinnedRow && pinnedColumn ? 'office-grid-frozen-corner' : '']
                    .filter(Boolean).join(' ');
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
                }
                element.append(text);
                element.style.width = `${width}px`;
                element.style.height = `${height}px`;
                element.style.left = `${columnLeft(cell.column)}px`;
                element.style.top = `${rowTop(cell.row)}px`;
                cells.set(key, element);
                body.append(element);
            }

            // Row and column headers: row numbers stick to the left edge, column letters to the top edge.
            const headerWanted = new Set<string>();
            for (const row of rowList) {
                headerWanted.add(`r${row}`);
                if (!headers.has(`r${row}`)) {
                    const header = document.createElement('div');
                    header.className = row <= layout.frozenRows ? 'office-grid-row-header office-grid-frozen' : 'office-grid-row-header';
                    header.dataset.index = String(row);
                    header.textContent = String(row);
                    header.style.width = `${GRID_ROW_HEADER_WIDTH}px`;
                    header.style.height = `${layout.rows.size(row)}px`;
                    headers.set(`r${row}`, header);
                    body.append(header);
                }
            }
            for (const column of columnList) {
                headerWanted.add(`c${column}`);
                if (!headers.has(`c${column}`)) {
                    const header = document.createElement('div');
                    header.className = column <= layout.frozenColumns ? 'office-grid-column-header office-grid-frozen' : 'office-grid-column-header';
                    header.dataset.index = String(column);
                    header.textContent = columnLabel(column);
                    header.style.width = `${layout.columns.size(column)}px`;
                    header.style.height = `${GRID_COLUMN_HEADER_HEIGHT}px`;
                    headers.set(`c${column}`, header);
                    body.append(header);
                }
            }
            for (const [key, header] of headers) {
                if (!headerWanted.has(key)) {
                    header.remove();
                    headers.delete(key);
                }
            }
            const range = anchor && active ? rangeBetween(anchor, active) : undefined;
            for (const [key, header] of headers) {
                const index = Number(header.dataset.index);
                if (key.startsWith('r')) {
                    header.style.top = `${rowTop(index)}px`;
                    header.style.left = `${scroller.scrollLeft}px`;
                    header.toggleAttribute('data-current', !!range && index >= range.top && index <= range.bottom);
                } else {
                    header.style.left = `${columnLeft(index)}px`;
                    header.style.top = `${scroller.scrollTop}px`;
                    header.toggleAttribute('data-current', !!range && index >= range.left && index <= range.right);
                }
            }
            // Frozen cells are pinned by the scroll offset; everything else sits at its sheet position.
            if (layout.frozenRows || layout.frozenColumns) {
                for (const element of cells.values()) {
                    if (element.classList.contains('office-grid-frozen')) {
                        element.style.left = `${columnLeft(Number(element.dataset.column))}px`;
                        element.style.top = `${rowTop(Number(element.dataset.row))}px`;
                    }
                }
            }
            for (const element of cells.values()) {
                element.toggleAttribute('aria-selected', inSelection(Number(element.dataset.row), Number(element.dataset.column)));
            }
            if (range) {
                selectionBox.hidden = false;
                selectionBox.style.left = `${columnLeft(range.left)}px`;
                selectionBox.style.top = `${rowTop(range.top)}px`;
                selectionBox.style.width = `${layout.columns.offset(range.right + 1) - layout.columns.offset(range.left)}px`;
                selectionBox.style.height = `${layout.rows.offset(range.bottom + 1) - layout.rows.offset(range.top)}px`;
            } else {
                selectionBox.hidden = true;
            }
            corner.style.left = `${scroller.scrollLeft}px`;
            corner.style.top = `${scroller.scrollTop}px`;
            corner.style.width = `${GRID_ROW_HEADER_WIDTH}px`;
            corner.style.height = `${GRID_COLUMN_HEADER_HEIGHT}px`;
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
            dismissed = false;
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
        const endDrag = (): void => {
            dragging = false;
        };

        const showSheet = (): void => {
            sheet = sheets[chooser.selectedIndex];
            layout = layoutFor(sheet);
            anchor = active = undefined;
            dismissed = false;
            highlighted = undefined;
            actions.hide();
            for (const element of [...cells.values(), ...headers.values()]) {
                element.remove();
            }
            cells.clear();
            headers.clear();
            scroller.setAttribute('aria-label', sheet.name);
            extentRows = initialExtent(layout.usedRows, Math.ceil(scroller.clientHeight / layout.defaultRow), GRID_GROW_ROWS, SPREADSHEET_MAX_ROWS);
            extentColumns = initialExtent(layout.usedColumns, Math.ceil(scroller.clientWidth / layout.defaultColumn), GRID_GROW_COLUMNS, SPREADSHEET_MAX_COLUMNS);
            updateSpacer();
            scroller.scrollTo(0, 0);
            renderWindow();
        };

        chooser.addEventListener('change', showSheet);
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
            const cell = cellAt(event.target);
            if (!cell) {
                actions.hide();
                return;
            }
            dragging = true;
            scroller.focus({ preventScroll: true });
            select(cell, event.shiftKey);
        });
        scroller.addEventListener('pointermove', event => {
            const cell = dragging ? cellAt(event.target) : undefined;
            if (cell && (cell.row !== active?.row || cell.column !== active?.column)) {
                select(cell, true);
            }
        });
        window.addEventListener('pointerup', endDrag);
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
        return {
            find(query) {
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
            clearMatch() {
                highlighted?.classList.remove('office-cell-match');
                highlighted = undefined;
            },
            dispose: () => {
                cancelAnimationFrame(frame);
                clearTimeout(scrollTimer);
                resize.disconnect();
                window.removeEventListener('pointerup', endDrag);
                actions.dispose();
                viewport.replaceChildren();
            },
        };
    },
});
