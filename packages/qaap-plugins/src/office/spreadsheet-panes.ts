// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { columnLabel, GRID_COLUMN_HEADER_HEIGHT, GRID_ROW_HEADER_WIDTH } from './spreadsheet-grid';

/**
 * The grid's pinned bands, built from `position: sticky` so the browser keeps them at the scroller edges. Nothing that
 * is pinned is ever moved from script: a scroll only changes which cells exist, never where a band or a cell sits.
 *
 * Flow (all children of `sheet`, in this order, so the floats and blocks start where the bands expect):
 *   columnBand      sticky top 0, height = header height. Holds the corner (sticky left 0) and the frozen column
 *                   headers (sticky left = row-number width), then the absolutely placed window column headers.
 *   rowBand         float at the left edge, sticky left 0, starts under the column band. Holds the frozen row headers
 *                   (sticky top = header height) and the absolutely placed window row headers.
 *   frozenRows      block sticky top = header height, starts under the column band. Holds the frozen corner
 *                   (float, sticky left = row-number width) and the absolutely placed frozen-row body cells.
 *   frozenColumns   float beside the row band, starts under the frozen rows. Holds the frozen-column body cells.
 * Body cells that are neither frozen row nor frozen column are absolutely placed directly in `sheet`.
 *
 * A sticky band's origin is its flow position, so offsets inside a band are measured from that origin: see the
 * per-pane placement in spreadsheets.ts (`localPosition`).
 */
export interface GridPanes {
    readonly sheet: HTMLElement;
    readonly columnBand: HTMLElement;
    readonly corner: HTMLElement;
    readonly frozenColumnHeaders: HTMLElement;
    readonly rowBand: HTMLElement;
    readonly frozenRowHeaders: HTMLElement;
    readonly frozenRows: HTMLElement;
    readonly frozenCorner: HTMLElement;
    readonly frozenColumns: HTMLElement;
}

/** Pixel sizes: the whole virtual sheet, and the frozen columns (width) and rows (height). */
export interface GridPaneSizes {
    readonly width: number;
    readonly height: number;
    readonly frozenWidth: number;
    readonly frozenHeight: number;
}

/** One header cell of a band: its 1-based sheet index, its offset from the band origin and its size along the axis. */
export interface GridHeaderPosition {
    readonly index: number;
    readonly offset: number;
    readonly size: number;
}

function pane(className: string): HTMLElement {
    const created = document.createElement('div');
    created.className = className;
    return created;
}

function setSize(target: HTMLElement, width: number, height: number): void {
    target.style.width = `${Math.max(0, width)}px`;
    target.style.height = `${Math.max(0, height)}px`;
}

/** Sets or clears a `="true"` attribute; `toggleAttribute` would leave an empty value, which the `[...="true"]` selectors miss. */
export function setGridFlag(target: HTMLElement, name: string, on: boolean): void {
    if (on) {
        target.setAttribute(name, 'true');
    } else {
        target.removeAttribute(name);
    }
}

/** Builds the bands inside the sheet. The sticky thresholds are fixed by the header constants, so they are set once here. */
export function createGridPanes(sheet: HTMLElement): GridPanes {
    const corner = pane('office-grid-corner');
    const frozenColumnHeaders = pane('office-grid-column-pinned');
    frozenColumnHeaders.style.left = `${GRID_ROW_HEADER_WIDTH}px`;
    const columnBand = pane('office-grid-column-band');
    columnBand.append(corner, frozenColumnHeaders);

    const frozenRowHeaders = pane('office-grid-row-pinned');
    frozenRowHeaders.style.top = `${GRID_COLUMN_HEADER_HEIGHT}px`;
    const rowBand = pane('office-grid-row-band');
    rowBand.append(frozenRowHeaders);

    const frozenCorner = pane('office-grid-frozen-corner');
    frozenCorner.style.left = `${GRID_ROW_HEADER_WIDTH}px`;
    const frozenRows = pane('office-grid-frozen-rows');
    frozenRows.style.top = `${GRID_COLUMN_HEADER_HEIGHT}px`;
    frozenRows.append(frozenCorner);

    const frozenColumns = pane('office-grid-frozen-columns');
    frozenColumns.style.left = `${GRID_ROW_HEADER_WIDTH}px`;

    sheet.append(columnBand, rowBand, frozenRows, frozenColumns);
    return { sheet, columnBand, corner, frozenColumnHeaders, rowBand, frozenRowHeaders, frozenRows, frozenCorner, frozenColumns };
}

/** Sizes every band and pane for the current extent and frozen panes. Runs when the extent or the sheet changes, never on scroll. */
export function sizeGridPanes(panes: GridPanes, sizes: GridPaneSizes): void {
    const bodyHeight = Math.max(0, sizes.height - GRID_COLUMN_HEADER_HEIGHT);
    setSize(panes.sheet, sizes.width, sizes.height);
    setSize(panes.columnBand, sizes.width, GRID_COLUMN_HEADER_HEIGHT);
    setSize(panes.corner, GRID_ROW_HEADER_WIDTH, GRID_COLUMN_HEADER_HEIGHT);
    setSize(panes.frozenColumnHeaders, sizes.frozenWidth, GRID_COLUMN_HEADER_HEIGHT);
    setSize(panes.rowBand, GRID_ROW_HEADER_WIDTH, bodyHeight);
    setSize(panes.frozenRowHeaders, GRID_ROW_HEADER_WIDTH, sizes.frozenHeight);
    setSize(panes.frozenRows, sizes.width, sizes.frozenHeight);
    setSize(panes.frozenCorner, sizes.frozenWidth, sizes.frozenHeight);
    setSize(panes.frozenColumns, sizes.frozenWidth, bodyHeight - sizes.frozenHeight);
}

/** The pane that holds a body cell: pinned rows and columns live in their own bands, everything else in the sheet. */
export function gridCellPane(panes: GridPanes, pinnedRow: boolean, pinnedColumn: boolean): HTMLElement {
    if (pinnedRow && pinnedColumn) {
        return panes.frozenCorner;
    }
    if (pinnedRow) {
        return panes.frozenRows;
    }
    return pinnedColumn ? panes.frozenColumns : panes.sheet;
}

/**
 * Makes a band hold exactly the header cells in `positions`. Cells that remain keep their element and position; new ones
 * are created at their fixed offset; the rest are removed. Only header cells of this axis are touched, so the corner and
 * the other bands inside the same parent are left alone.
 */
export function syncGridHeaders(
    band: HTMLElement,
    axis: 'row' | 'column',
    positions: readonly GridHeaderPosition[],
    current: (index: number) => boolean,
): void {
    const className = `office-grid-${axis}-header`;
    const existing = new Map<number, HTMLElement>();
    for (const child of Array.from(band.children)) {
        if (child instanceof HTMLElement && child.classList.contains(className)) {
            existing.set(Number(child.dataset.index), child);
        }
    }
    const wanted = new Set(positions.map(position => position.index));
    for (const [index, child] of existing) {
        if (!wanted.has(index)) {
            child.remove();
            existing.delete(index);
        }
    }
    for (const position of positions) {
        let header = existing.get(position.index);
        if (!header) {
            header = pane(className);
            header.dataset.index = String(position.index);
            // The label is fixed for the index, so it is set once with the cell: A, B, ... for columns and 1, 2, ... for rows.
            header.textContent = axis === 'row' ? String(position.index) : columnLabel(position.index);
            if (axis === 'row') {
                header.style.top = `${position.offset}px`;
                header.style.width = `${GRID_ROW_HEADER_WIDTH}px`;
                header.style.height = `${position.size}px`;
            } else {
                header.style.left = `${position.offset}px`;
                header.style.width = `${position.size}px`;
                header.style.height = `${GRID_COLUMN_HEADER_HEIGHT}px`;
            }
            band.append(header);
        }
        setGridFlag(header, 'data-current', current(position.index));
    }
}

/** Removes every row and column header from the bands, when the sheet changes and the old offsets no longer apply. */
export function clearGridHeaders(panes: GridPanes): void {
    for (const band of [panes.columnBand, panes.frozenColumnHeaders, panes.rowBand, panes.frozenRowHeaders]) {
        for (const header of Array.from(band.querySelectorAll('.office-grid-column-header, .office-grid-row-header'))) {
            header.remove();
        }
    }
}
