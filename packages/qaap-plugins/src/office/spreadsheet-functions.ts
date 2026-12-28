// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import FormulaParser = require('fast-formula-parser');

/* Common Excel functions the formula engine does not have. */

const failure = (code: string): Error => new FormulaParser.FormulaError(code);

function raw(arg: unknown): unknown {
    return arg && typeof arg === 'object' && 'value' in arg ? (arg as { value: unknown }).value : arg;
}

/** The cells of an argument as rows; a single value is one cell. */
function grid(arg: unknown): unknown[][] {
    const value = raw(arg);
    return Array.isArray(value) ? value.map(row => Array.isArray(row) ? row : [row]) : [[value]];
}

const flat = (arg: unknown): unknown[] => grid(arg).flat();
const scalar = (arg: unknown): unknown => grid(arg)[0]?.[0];
const text = (arg: unknown): string => {
    const value = scalar(arg);
    return value === null || value === undefined ? '' : typeof value === 'boolean' ? String(value).toUpperCase() : String(value);
};
const number = (arg: unknown): number => {
    const value = scalar(arg);
    const result = value === null || value === undefined || value === '' ? 0 : Number(value);
    if (!Number.isFinite(result)) {
        throw failure('#VALUE!');
    }
    return result;
};

function numbers(args: readonly unknown[]): number[] {
    const values = args.flatMap(flat);
    const error = values.find(value => value instanceof FormulaParser.FormulaError);
    if (error) {
        throw error;
    }
    return values.filter((value): value is number => typeof value === 'number');
}

/** The numbers SUM adds: a range skips its texts, a value written in the call must be a number. Errors stop both. */
function addends(args: readonly unknown[]): number[] {
    return args.flatMap(arg => {
        const { isRangeRef, isCellRef, isArray } = (arg ?? {}) as { isRangeRef?: boolean; isCellRef?: boolean; isArray?: boolean };
        const value = scalar(arg);
        return isRangeRef || isCellRef || isArray || value instanceof FormulaParser.FormulaError ? numbers([arg]) : [number(arg)];
    });
}

/** A SUMIFS-style condition: `>10`, `<>x`, `a*`, or a plain value. */
function condition(arg: unknown): (value: unknown) => boolean {
    const wanted = scalar(arg);
    const match = typeof wanted === 'string' ? /^(<=|>=|<>|=|<|>)?([\s\S]*)$/.exec(wanted)! : undefined;
    const operator = match?.[1] ?? '=';
    const operand: unknown = match ? match[2] : wanted;
    const amount = operand === '' || operand === null || typeof operand === 'boolean' ? NaN : Number(operand);
    if (!Number.isNaN(amount)) {
        return value => {
            const actual = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
            return operator === '<>' ? actual !== amount : operator === '=' ? actual === amount : operator === '<' ? actual < amount
                : operator === '>' ? actual > amount : operator === '<=' ? actual <= amount : actual >= amount;
        };
    }
    const pattern = new RegExp(`^${String(operand ?? '').replace(/~([*?~])|[.+^${}()|[\]\\]|\*|\?/g, (char, escaped) =>
        escaped ? `\\${escaped}` : char === '*' ? '[\\s\\S]*' : char === '?' ? '[\\s\\S]' : `\\${char}`)}$`, 'i');
    return value => pattern.test(value === null || value === undefined ? '' : String(value)) !== (operator === '<>');
}

/** Positions of the cells that meet every range and condition pair. */
function matching(pairs: readonly unknown[]): number[] {
    const columns = Array.from({ length: Math.floor(pairs.length / 2) }, (_, index) => ({ cells: flat(pairs[index * 2]), test: condition(pairs[index * 2 + 1]) }));
    if (!columns.length || columns.some(column => column.cells.length !== columns[0].cells.length)) {
        throw failure('#VALUE!');
    }
    return columns[0].cells.map((_cell, index) => index).filter(index => columns.every(column => column.test(column.cells[index])));
}

function amounts(range: unknown, pairs: readonly unknown[]): number[] {
    const cells = flat(range);
    return matching(pairs).map(index => cells[index]).filter((value): value is number => typeof value === 'number');
}

function same(a: unknown, b: unknown): boolean {
    return typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function place(wanted: unknown, cells: readonly unknown[], mode: number): number {
    if (!mode) {
        const test = typeof wanted === 'string' && /[*?]/.test(wanted) ? condition(wanted) : (value: unknown) => same(value, wanted);
        return cells.findIndex(test);
    }
    let found = -1;
    cells.forEach((value, index) => {
        if (typeof value === typeof wanted && value !== null && (mode > 0 ? (value as number) <= (wanted as number) : (value as number) >= (wanted as number))
            && (found < 0 || (mode > 0 ? (value as number) >= (cells[found] as number) : (value as number) <= (cells[found] as number)))) {
            found = index;
        }
    });
    return found;
}

function deviation(args: readonly unknown[], sample: number): number {
    const values = numbers(args);
    if (values.length <= sample) {
        throw failure('#DIV/0!');
    }
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - sample);
}

function nth(args: readonly unknown[], largest: boolean): number {
    const values = numbers([args[0]]).sort((a, b) => largest ? b - a : a - b);
    const index = Math.ceil(number(args[1]));
    if (index < 1 || index > values.length) {
        throw failure('#NUM!');
    }
    return values[index - 1];
}

const mean = (values: readonly number[]): number => {
    if (!values.length) {
        throw failure('#DIV/0!');
    }
    return values.reduce((sum, value) => sum + value, 0) / values.length;
};

const variance = (sample: number) => (...args: unknown[]): number => deviation(args, sample);
const spread = (sample: number) => (...args: unknown[]): number => Math.sqrt(deviation(args, sample));

const extreme = (values: readonly number[], pick: (a: number, b: number) => number): number => values.length ? values.reduce((best, value) => pick(best, value)) : 0;

function rank(value: unknown, range: unknown, ascending?: unknown): number {
    const values = numbers([range]);
    const wanted = number(value);
    if (!values.includes(wanted)) {
        throw failure('#N/A');
    }
    return 1 + values.filter(item => ascending !== undefined && number(ascending) ? item < wanted : item > wanted).length;
}

export const SPREADSHEET_FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
    MIN: (...args) => extreme(numbers(args), Math.min),
    MAX: (...args) => extreme(numbers(args), Math.max),
    // The engine has these two, but it skips error cells where Excel stops at them.
    SUM: (...args) => addends(args).reduce((sum, value) => sum + value, 0),
    AVERAGE: (...args) => mean(addends(args)),
    COUNTA: (...args) => args.flatMap(flat).filter(value => value !== null && value !== undefined).length,
    COUNTBLANK: range => flat(range).filter(value => value === null || value === undefined || value === '').length,
    MEDIAN: (...args) => {
        const values = numbers(args).sort((a, b) => a - b);
        return mean(values.slice(Math.floor((values.length - 1) / 2), Math.floor(values.length / 2) + 1));
    },
    LARGE: (...args) => nth(args, true),
    SMALL: (...args) => nth(args, false),
    RANK: rank,
    'RANK.EQ': rank,
    'VAR': variance(1), 'VAR.S': variance(1), 'VAR.P': variance(0), 'VARP': variance(0),
    'STDEV': spread(1), 'STDEV.S': spread(1), 'STDEV.P': spread(0), 'STDEVP': spread(0),
    COUNTIFS: (...pairs) => matching(pairs).length,
    SUMIFS: (range, ...pairs) => amounts(range, pairs).reduce((sum, value) => sum + value, 0),
    AVERAGEIFS: (range, ...pairs) => mean(amounts(range, pairs)),
    MAXIFS: (range, ...pairs) => extreme(amounts(range, pairs), Math.max),
    MINIFS: (range, ...pairs) => extreme(amounts(range, pairs), Math.min),
    MATCH: (wanted, range, mode) => {
        const index = place(scalar(wanted), flat(range), mode === undefined ? 1 : number(mode));
        if (index < 0) {
            throw failure('#N/A');
        }
        return index + 1;
    },
    XLOOKUP: (wanted, range, result, missing) => {
        const index = place(scalar(wanted), flat(range), 0);
        if (index < 0) {
            if (missing === undefined || missing === null) {
                throw failure('#N/A');
            }
            return scalar(missing);
        }
        return flat(result)[index];
    },
    LEN: value => text(value).length,
    UPPER: value => text(value).toUpperCase(),
    VALUE: value => {
        const amount = text(value).trim();
        return number(amount.endsWith('%') ? Number(amount.slice(0, -1)) / 100 : amount.replace(/[$€£,\s]/g, ''));
    },
    SUBSTITUTE: (source, from, to, which) => {
        const search = text(from);
        if (!search) {
            return text(source);
        }
        const parts = text(source).split(search);
        const only = which === undefined || which === null ? 0 : number(which);
        return parts.reduce((result, part, index) => result + (only && index !== only ? search : text(to)) + part);
    },
    TEXTJOIN: (separator, skip, ...args) => args.flatMap(flat).map(value => text(value)).filter(value => value || !scalar(skip)).join(text(separator)),
};
