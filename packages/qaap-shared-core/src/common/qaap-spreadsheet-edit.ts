// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

export type SpreadsheetValue = string | number | boolean | null;
export interface SpreadsheetFormat {
    readonly bold?: boolean;
    readonly italic?: boolean;
    readonly underline?: boolean;
    readonly strikethrough?: boolean;
    /** `auto` follows the content: text to the left, numbers to the right. */
    readonly alignment?: 'left' | 'center' | 'right' | 'auto';
    readonly verticalAlignment?: 'top' | 'middle' | 'bottom';
    readonly wrap?: boolean;
    readonly fontSize?: number;
    readonly border?: 'all' | 'outer' | 'none';
    /** `#RRGGBB`, or `none` to remove it. */
    readonly fill?: string;
    /** `#RRGGBB`, or `none` for the default text color. */
    readonly color?: string;
    readonly numberFormat?: string;
    readonly width?: number;
}
export const SPREADSHEET_CHARTS = ['column', 'line', 'bar', 'stacked', 'percent', 'area', 'doughnut', 'pie', 'scatter', 'timeline', 'status', 'kpi', 'funnel', 'progress', 'waterfall'] as const;
export type SpreadsheetChart = typeof SPREADSHEET_CHARTS[number];
export type SpreadsheetEdit =
    | { op: 'add_chart'; sheet: string; range: string; type: SpreadsheetChart; title?: string }
    | { op: 'create'; sheet: string }
    | { op: 'write_cells'; sheet: string; cell: string; values: SpreadsheetValue[][] }
    | { op: 'format_cells'; sheet: string; range: string; format: SpreadsheetFormat }
    | { op: 'manage_sheets'; sheet: string; action: 'add' | 'rename'; newName?: string };

export interface SpreadsheetDetail {
    readonly address: string;
    readonly value: SpreadsheetValue;
    readonly formula?: string;
    readonly error?: string;
    readonly numberFormat?: string;
}

export function isSpreadsheetValue(value: unknown): value is SpreadsheetValue {
    return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
        || (typeof value === 'string' && value.length <= 32767);
}

function sheetName(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && value.length <= 31 && !/[:\\/?*[\]]|^'|'$/.test(value)
        && ![...value].some(char => char.charCodeAt(0) < 32);
}

function validFormat(value: unknown): value is SpreadsheetFormat {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
        return false;
    }
    return Object.entries(value).every(([key, field]) => {
        switch (key) {
            case 'bold': case 'italic': case 'underline': case 'strikethrough': case 'wrap': return typeof field === 'boolean';
            case 'alignment': return ['left', 'center', 'right', 'auto'].includes(field);
            case 'verticalAlignment': return ['top', 'middle', 'bottom'].includes(field);
            case 'border': return ['all', 'outer', 'none'].includes(field);
            case 'fontSize': return typeof field === 'number' && field >= 6 && field <= 96;
            case 'fill': case 'color': return typeof field === 'string' && /^(?:none|#[\da-f]{6})$/i.test(field);
            case 'numberFormat': return typeof field === 'string' && field.length > 0 && field.length <= 128;
            case 'width': return typeof field === 'number' && field >= 1 && field <= 255;
            default: return false;
        }
    });
}

/** Both the token endpoint and the iframe validate edits. The grid also checks the exact Excel bounds. */
export function parseSpreadsheetEdit(op: SpreadsheetEdit['op'], args: Record<string, unknown>): SpreadsheetEdit | undefined {
    const { sheet = op === 'create' ? 'Sheet1' : undefined, cell, range, values, format, action, newName } = args;
    const only = (...keys: string[]): boolean => Object.keys(args).every(key => ['sheet', 'path', ...keys].includes(key));
    if (!sheetName(sheet)) {
        return undefined;
    }
    switch (op) {
        case 'create':
            return only() ? { op, sheet } : undefined;
        case 'write_cells':
            if (only('cell', 'values') && typeof cell === 'string' && /^[a-z]{1,3}[1-9]\d{0,6}$/i.test(cell)
                && Array.isArray(values) && values.length && values.length <= 2000
                // Rows may differ in length, such as a title, an empty line and a table: the cells a short row does not name stay as they are.
                && values.every(row => Array.isArray(row) && row.every(isSpreadsheetValue)) && values.some(row => row.length)
                && values.reduce((count: number, row: unknown[]) => count + row.length, 0) <= 2000) {
                return { op, sheet, cell, values };
            }
            return undefined;
        case 'format_cells':
            return only('range', 'format') && typeof range === 'string' && /^[a-z]{1,3}[1-9]\d{0,6}(?::[a-z]{1,3}[1-9]\d{0,6})?$/i.test(range)
                && validFormat(format) ? { op, sheet, range, format } : undefined;
        case 'add_chart': {
            const { type, title } = args;
            const kind = SPREADSHEET_CHARTS.find(item => item === type);
            return only('range', 'type', 'title') && kind && typeof range === 'string' && /^[a-z]{1,3}[1-9]\d{0,6}:[a-z]{1,3}[1-9]\d{0,6}$/i.test(range)
                && (title === undefined || (typeof title === 'string' && title.length <= 200)) ? { op, sheet, range, type: kind, ...(title ? { title } : {}) } : undefined;
        }
        case 'manage_sheets':
            if (action === 'add' && only('action')) {
                return { op, sheet, action };
            }
            return action === 'rename' && only('action', 'newName') && sheetName(newName) ? { op, sheet, action, newName } : undefined;
    }
}
