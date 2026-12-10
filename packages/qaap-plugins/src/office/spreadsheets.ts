// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type Cell, ValueType, Workbook, type Worksheet } from 'exceljs';
import { createOfficeSelection } from './office-selection';
import { addOfficePager, MAX_FIND_RESULTS, OfficeMatch, officeLabels, startOfficeViewer } from './viewer';

const ROWS_PER_PAGE = 80;
const COLUMNS_PER_PAGE = 26;
const MAX_CONTEXT_CELLS = 400;
const pixelsPerPoint = 96 / 72;

interface CellLocation {
    readonly row: number;
    readonly column: number;
}

function heading(text: string, scope: 'row' | 'col'): HTMLTableCellElement {
    const cell = document.createElement('th');
    cell.scope = scope;
    cell.textContent = text;
    return cell;
}

function columnLabel(index: number): string {
    let label = '';
    for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
        label = String.fromCharCode(65 + (value - 1) % 26) + label;
    }
    return label;
}

function address({ row, column }: CellLocation): string {
    return `${columnLabel(column)}${row}`;
}

function color(argb: string | undefined): string {
    return argb && /^(?:[\da-f]{2})?[\da-f]{6}$/i.test(argb) ? `#${argb.slice(-6)}` : '';
}

function styleCell(cell: HTMLTableCellElement, value: Cell): void {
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
        cell.style.verticalAlign = alignment.vertical === 'middle' ? 'middle' : alignment.vertical;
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

function sheetValue(sheet: Worksheet, row: number, column: number): string {
    const cell = sheet.findRow(row)?.findCell(column);
    return cell ? valueText(cell) : '';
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
        const sheetControls = document.createElement('div');
        sheetControls.className = 'office-view-controls';
        controls.append(chooser, sheetControls);

        const scroller = document.createElement('div');
        scroller.className = 'office-sheet-scroll';
        viewport.append(scroller);
        const actions = createOfficeSelection(viewport, scroller, true);

        let sheet = sheets[0];
        let rowPage = 0;
        let colPage = 0;
        let setRowPager: ((index: number) => void) | undefined;
        let setColumnPager: ((index: number) => void) | undefined;
        let table: HTMLTableElement;
        let anchor: CellLocation | undefined;
        let selected: CellLocation | undefined;
        let highlighted: HTMLElement | undefined;

        const locate = (location: CellLocation): HTMLTableCellElement | undefined =>
            table.querySelector<HTMLTableCellElement>(`[data-address="${address(location)}"]`) ?? undefined;
        const clearMatch = (): void => {
            highlighted?.classList.remove('office-cell-match');
            highlighted = undefined;
        };
        const selection = (location: CellLocation, extend: boolean): void => {
            const start = extend && anchor ? anchor : location;
            selected = location;
            anchor = start;
            const first = { row: Math.min(start.row, location.row), column: Math.min(start.column, location.column) };
            const last = { row: Math.max(start.row, location.row), column: Math.max(start.column, location.column) };
            for (const cell of table.querySelectorAll<HTMLTableCellElement>('td')) {
                const row = Number(cell.dataset.row);
                const column = Number(cell.dataset.column);
                const active = row >= first.row && row <= last.row && column >= first.column && column <= last.column;
                if (active) {
                    cell.setAttribute('aria-selected', 'true');
                } else {
                    cell.removeAttribute('aria-selected');
                }
                cell.tabIndex = row === location.row && column === location.column ? 0 : -1;
            }
            for (const header of table.querySelectorAll<HTMLElement>('th[data-index]')) {
                const index = Number(header.dataset.index);
                const isRow = header.getAttribute('scope') === 'row';
                header.dataset.current = String(isRow ? index >= first.row && index <= last.row : index >= first.column && index <= last.column);
            }
            const cell = locate(location);
            if (!cell) {
                actions.hide();
                return;
            }
            const lines: string[] = [];
            let count = 0;
            for (let row = first.row; row <= last.row && count < MAX_CONTEXT_CELLS; row++) {
                const values: string[] = [];
                for (let column = first.column; column <= last.column && count < MAX_CONTEXT_CELLS; column++) {
                    values.push(sheetValue(sheet, row, column).slice(0, 512).replace(/[\r\n\t]/g, ' '));
                    count++;
                }
                lines.push(values.join('\t'));
            }
            const label = first.row === last.row && first.column === last.column ? address(first) : `${address(first)}:${address(last)}`;
            actions.show(cell, `${sheet.name} · ${label}`, lines.join('\n'));
        };
        const render = (): void => {
            clearMatch();
            actions.hide();
            const firstRow = rowPage * ROWS_PER_PAGE + 1;
            const firstCol = colPage * COLUMNS_PER_PAGE + 1;
            const lastRow = Math.min(Math.max(ROWS_PER_PAGE, sheet.rowCount), firstRow + ROWS_PER_PAGE - 1);
            const lastCol = Math.min(Math.max(COLUMNS_PER_PAGE, sheet.columnCount), firstCol + COLUMNS_PER_PAGE - 1);
            table = document.createElement('table');
            table.className = 'office-sheet';
            table.setAttribute('aria-label', sheet.name);
            table.setAttribute('role', 'grid');
            const columns = document.createElement('colgroup');
            const rowHeaders = document.createElement('col');
            rowHeaders.style.width = '42px';
            columns.append(rowHeaders);
            let width = 42;
            const top = table.createTHead().insertRow();
            top.append(heading('', 'col'));
            for (let column = firstCol; column <= lastCol; column++) {
                const properties = sheet.columns?.[column - 1];
                const col = document.createElement('col');
                const size = properties?.hidden ? 0 : Math.min(1000, Math.max(12, (properties?.width ?? sheet.properties.defaultColWidth ?? 8.43) * 7 + 5));
                col.style.width = `${size}px`;
                if (properties?.hidden) {
                    col.style.visibility = 'collapse';
                }
                width += size;
                columns.append(col);
                const header = heading(columnLabel(column), 'col');
                header.dataset.index = String(column);
                top.append(header);
            }
            table.prepend(columns);
            table.style.width = `${width}px`;
            const body = table.createTBody();
            for (let row = firstRow; row <= lastRow; row++) {
                const data = sheet.findRow(row);
                const line = body.insertRow();
                const height = data?.height ?? sheet.properties.defaultRowHeight ?? 15;
                line.style.height = `${Math.max(14, height * pixelsPerPoint)}px`;
                line.hidden = data?.hidden ?? false;
                const header = heading(String(row), 'row');
                header.dataset.index = String(row);
                line.append(header);
                for (let column = firstCol; column <= lastCol; column++) {
                    const value = data?.findCell(column);
                    const cell = line.insertCell();
                    cell.dataset.row = String(row);
                    cell.dataset.column = String(column);
                    cell.dataset.address = address({ row, column });
                    cell.tabIndex = row === firstRow && column === firstCol ? 0 : -1;
                    if (value) {
                        cell.textContent = value.type === ValueType.Merge ? '' : valueText(value);
                        cell.title = value.formula ? `=${value.formula}` : cell.textContent;
                        styleCell(cell, value);
                    }
                }
            }
            scroller.replaceChildren(table);
            scroller.scrollTo(0, 0);
        };
        const showSheet = (): void => {
            sheet = sheets[chooser.selectedIndex];
            rowPage = colPage = 0;
            anchor = selected = undefined;
            sheetControls.replaceChildren();
            setRowPager = sheet.rowCount > ROWS_PER_PAGE ? addOfficePager(sheetControls, Math.ceil(sheet.rowCount / ROWS_PER_PAGE), index => {
                anchor = selected = undefined;
                rowPage = index;
                render();
            }) : undefined;
            setColumnPager = sheet.columnCount > COLUMNS_PER_PAGE ? addOfficePager(sheetControls, Math.ceil(sheet.columnCount / COLUMNS_PER_PAGE), index => {
                anchor = selected = undefined;
                colPage = index;
                render();
            }) : undefined;
            render();
        };
        const showCell = (location: CellLocation): HTMLTableCellElement | undefined => {
            const nextRow = Math.floor((location.row - 1) / ROWS_PER_PAGE);
            const nextCol = Math.floor((location.column - 1) / COLUMNS_PER_PAGE);
            if (nextRow !== rowPage || nextCol !== colPage) {
                rowPage = nextRow;
                colPage = nextCol;
                setRowPager?.(rowPage);
                setColumnPager?.(colPage);
                render();
            }
            const cell = locate(location);
            cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            return cell;
        };

        chooser.addEventListener('change', showSheet);
        scroller.addEventListener('click', event => {
            const cell = event.target instanceof Element ? event.target.closest<HTMLTableCellElement>('td[data-address]') : undefined;
            if (cell) {
                selection({ row: Number(cell.dataset.row), column: Number(cell.dataset.column) }, event.shiftKey);
                cell.focus({ preventScroll: true });
            } else {
                actions.hide();
            }
        });
        scroller.addEventListener('keydown', event => {
            const target = event.target;
            if (!(target instanceof HTMLTableCellElement) || !target.dataset.address) {
                return;
            }
            const current = selected ?? { row: Number(target.dataset.row), column: Number(target.dataset.column) };
            const keys: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
            if (event.key === 'Escape') {
                actions.hide();
            } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                selection(current, event.shiftKey);
            } else if (Object.hasOwn(keys, event.key)) {
                event.preventDefault();
                const [y, x] = keys[event.key];
                let row = current.row + y;
                let column = current.column + x;
                while (y && sheet.findRow(row)?.hidden) {
                    row += y;
                }
                while (x && sheet.columns?.[column - 1]?.hidden) {
                    column += x;
                }
                if (row > 0 && row <= Math.max(sheet.rowCount, ROWS_PER_PAGE) && column > 0 && column <= Math.max(sheet.columnCount, COLUMNS_PER_PAGE)) {
                    const next = { row, column };
                    showCell(next)?.focus({ preventScroll: true });
                    selection(next, event.shiftKey);
                }
            }
        });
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
                                    clearMatch();
                                    actions.hide();
                                    highlighted = showCell({ row: row.number, column });
                                    highlighted?.classList.add('office-cell-match');
                                });
                            }
                        });
                    });
                });
                return results;
            },
            clearMatch,
            dispose: () => {
                actions.dispose();
                viewport.replaceChildren();
            },
        };
    },
});
