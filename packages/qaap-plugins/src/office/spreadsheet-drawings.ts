// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { Worksheet } from 'exceljs';
import { CHART_COLORS, type ChartReference, type DrawingAnchor, drawingsOf, type SheetDrawing } from './spreadsheet-chart';
import { type ChartData, drawChart } from './spreadsheet-chart-view';
import { plainValue } from './spreadsheet-data';
import type { GridAxis } from './spreadsheet-grid';

export interface DrawingBox { readonly left: number; readonly top: number; readonly width: number; readonly height: number }

/** Pixels inside the sheet, headers excluded. */
export function drawingBox(anchor: DrawingAnchor, rows: GridAxis, columns: GridAxis): DrawingBox {
    const left = columns.offset(anchor.fromColumn) + anchor.fromX;
    const top = rows.offset(anchor.fromRow) + anchor.fromY;
    return { left, top, width: Math.max(40, columns.offset(anchor.toColumn) + anchor.toX - left), height: Math.max(30, rows.offset(anchor.toRow) + anchor.toY - top) };
}

export function drawingAnchor(box: DrawingBox, rows: GridAxis, columns: GridAxis): DrawingAnchor {
    const at = (axis: GridAxis, position: number): [number, number] => {
        const index = axis.at(Math.max(0, position));
        return [index, Math.round(Math.max(0, position) - axis.offset(index))];
    };
    const [fromRow, fromY] = at(rows, box.top);
    const [fromColumn, fromX] = at(columns, box.left);
    const [toRow, toY] = at(rows, box.top + box.height);
    const [toColumn, toX] = at(columns, box.left + box.width);
    return { fromRow, fromColumn, fromX, fromY, toRow, toColumn, toX, toY };
}

const MAX_POINTS = 500;

export interface ReferenceReader {
    sheet(name: string): Worksheet | undefined;
    text(sheet: Worksheet, row: number, column: number): string;
}

function read(reference: ChartReference | undefined, reader: ReferenceReader): { readonly numbers: (number | undefined)[]; readonly texts: string[] } {
    const sheet = reference && reader.sheet(reference.sheet);
    const numbers: (number | undefined)[] = [];
    const texts: string[] = [];
    if (reference && sheet) {
        const { top, left, bottom, right } = reference.range;
        for (let row = top; row <= bottom && texts.length < MAX_POINTS; row++) {
            if (sheet.findRow(row)?.hidden) {
                continue;
            }
            for (let column = left; column <= right; column++) {
                const value = plainValue(sheet.findRow(row)?.findCell(column));
                numbers.push(typeof value === 'number' ? value : value instanceof Date ? value.getTime() / 86400000 + 25569 : undefined);
                texts.push(reader.text(sheet, row, column));
            }
        }
    }
    return { numbers, texts };
}

export function readNumbers(reference: ChartReference, reader: ReferenceReader): (number | undefined)[] {
    return read(reference, reader).numbers;
}

function chartData(chart: NonNullable<SheetDrawing['chart']>, reader: ReferenceReader): ChartData | undefined {
    if (!chart.kind) {
        return undefined;
    }
    const series = chart.series.filter(item => item.values).map((item, index) => {
        const { numbers, texts } = read(item.values, reader);
        const name = typeof item.name === 'string' ? item.name : read(item.name, reader).texts[0];
        return { name: name || `Series ${index + 1}`, color: item.color ?? CHART_COLORS[index % CHART_COLORS.length], values: numbers, texts };
    });
    const categories = chart.series[0]?.categories;
    const named = categories && read(categories, reader);
    // Scatter charts place their points by number, so they need the plain value and not its formatted text.
    const labels = named ? chart.kind === 'scatter' ? named.numbers.map((value, index) => value === undefined ? named.texts[index] : String(value)) : named.texts
        : Array.from({ length: Math.max(0, ...series.map(item => item.values.length)) }, (_, index) => String(index + 1));
    return { kind: chart.kind, ...(chart.title ? { title: chart.title } : {}), labels, series };
}

export interface DrawingLayer {
    /** Draws the sheet's charts and images again: the sheet, a cell or the layout changed. */
    render(sheet: Worksheet, rows: GridAxis, columns: GridAxis): void;
    /** Deletes the selected drawing; false when none is selected. */
    remove(): boolean;
    deselect(): void;
    dispose(): void;
}

/** Charts and images floating over the cells: select, drag, resize from the corner and delete. */
export function createDrawingLayer(host: HTMLElement, origin: { readonly left: number; readonly top: number }, reader: ReferenceReader, options: {
    readonly editable: boolean; readonly unsupported: string; readonly deleteLabel: string; change(index: number, anchor: DrawingAnchor | undefined): void;
}): DrawingLayer {
    const layer = document.createElement('div');
    layer.className = 'office-drawings';
    host.append(layer);
    let selected: number | undefined;
    let urls: string[] = [];
    let drag: AbortController | undefined;
    const mark = (): void => {
        for (const element of layer.querySelectorAll<HTMLElement>('.office-drawing')) {
            element.classList.toggle('office-drawing-selected', Number(element.dataset.index) === selected);
        }
    };
    const clear = (): void => {
        drag?.abort();
        for (const url of urls) {
            URL.revokeObjectURL(url);
        }
        urls = [];
        layer.replaceChildren();
    };
    return {
        render(sheet, rows, columns) {
            clear();
            for (const drawing of drawingsOf(sheet)) {
                const box = drawingBox(drawing.anchor, rows, columns);
                const element = document.createElement('div');
                element.className = 'office-drawing';
                element.dataset.index = String(drawing.index);
                const place = (next: DrawingBox): void => {
                    element.style.left = `${origin.left + next.left}px`;
                    element.style.top = `${origin.top + next.top}px`;
                    element.style.width = `${next.width}px`;
                    element.style.height = `${next.height}px`;
                };
                place(box);
                const data = drawing.chart && chartData(drawing.chart, reader);
                const paint = (width: number, height: number): void => {
                    if (data) {
                        element.querySelector('svg.office-chart')?.remove();
                        element.prepend(drawChart(data, width, height));
                    }
                };
                if (drawing.image && /^image\/(?:png|jpe?g|gif|webp|bmp|svg\+xml)$/.test(drawing.image.type)) {
                    const image = document.createElement('img');
                    const url = URL.createObjectURL(new Blob([new Uint8Array(drawing.image.data)], { type: drawing.image.type }));
                    urls.push(url);
                    image.src = url;
                    image.draggable = false;
                    image.alt = '';
                    element.classList.add('office-drawing-image');
                    element.append(image);
                } else if (data) {
                    paint(box.width, box.height);
                } else {
                    const note = document.createElement('p');
                    note.textContent = options.unsupported;
                    element.append(note);
                }
                if (options.editable) {
                    const remove = document.createElement('button');
                    remove.type = 'button';
                    remove.className = 'office-drawing-delete';
                    remove.textContent = '×';
                    remove.title = options.deleteLabel;
                    remove.setAttribute('aria-label', options.deleteLabel);
                    remove.onclick = () => {
                        selected = undefined;
                        options.change(drawing.index, undefined);
                    };
                    const corner = document.createElement('i');
                    corner.className = 'office-drawing-resize';
                    element.append(remove, corner);
                }
                element.onpointerdown = event => {
                    event.stopPropagation();
                    selected = drawing.index;
                    mark();
                    if (!options.editable || event.button || event.target instanceof HTMLButtonElement) {
                        return;
                    }
                    event.preventDefault();
                    host.parentElement?.focus({ preventScroll: true });
                    const resizing = (event.target as Element).classList.contains('office-drawing-resize');
                    let next = box;
                    drag?.abort();
                    drag = new AbortController();
                    const { signal } = drag;
                    window.addEventListener('pointermove', move => {
                        const x = move.clientX - event.clientX;
                        const y = move.clientY - event.clientY;
                        next = resizing ? { ...box, width: Math.max(120, box.width + x), height: Math.max(80, box.height + y) } : { ...box, left: Math.max(0, box.left + x), top: Math.max(0, box.top + y) };
                        place(next);
                        if (resizing) {
                            paint(next.width, next.height);
                        }
                    }, { signal });
                    window.addEventListener('pointerup', () => {
                        drag?.abort();
                        if (Math.abs(next.left - box.left) + Math.abs(next.top - box.top) + Math.abs(next.width - box.width) + Math.abs(next.height - box.height) > 2) {
                            options.change(drawing.index, drawingAnchor(next, rows, columns));
                        }
                    }, { signal });
                    window.addEventListener('pointercancel', () => {
                        drag?.abort();
                        place(box);
                        paint(box.width, box.height);
                    }, { signal });
                };
                layer.append(element);
            }
            mark();
        },
        remove() {
            const index = selected;
            selected = undefined;
            if (index === undefined || !options.editable) {
                return false;
            }
            options.change(index, undefined);
            return true;
        },
        deselect() {
            if (selected !== undefined) {
                selected = undefined;
                mark();
            }
        },
        dispose() {
            clear();
            layer.remove();
        },
    };
}
