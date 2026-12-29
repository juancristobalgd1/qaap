// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { SpreadsheetValue } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';

/** How numbers are written: as the person's language does, or one of the fixed styles. */
export type NumberStyle = 'auto' | 'point' | 'comma' | 'space';
export const NUMBER_STYLES: readonly NumberStyle[] = ['auto', 'point', 'comma', 'space'];

interface Separators { readonly decimal: string; readonly group: string }
const FIXED: Readonly<Record<Exclude<NumberStyle, 'auto'>, Separators>> = {
    point: { decimal: '.', group: ',' }, comma: { decimal: ',', group: '.' }, space: { decimal: ',', group: '\u00a0' },
};

export function languageSeparators(language: string | undefined): Separators {
    const parts = new Intl.NumberFormat(language).formatToParts(1234567.5);
    const part = (type: string): string | undefined => parts.find(item => item.type === type)?.value;
    const decimal = part('decimal') === ',' ? ',' : '.';
    const group = part('group') ?? '';
    return { decimal, group: decimal === ',' ? group === '.' ? '.' : '\u00a0' : ',' };
}

/** Whether the language writes the day before the month. */
function dayFirst(language: string | undefined): boolean {
    const parts = new Intl.DateTimeFormat(language, { day: 'numeric', month: 'numeric', year: 'numeric' }).formatToParts(new Date(2026, 11, 28)).map(part => part.type);
    return parts.indexOf('day') < parts.indexOf('month');
}

let style: NumberStyle = 'auto';
let separators: Separators | undefined;

export function numberStyle(): NumberStyle {
    return style;
}

export function setNumberStyle(value: NumberStyle): void {
    style = value;
    separators = undefined;
}

function current(): Separators {
    return separators ??= style === 'auto' ? languageSeparators(typeof navigator === 'undefined' ? 'en' : navigator.language) : FIXED[style];
}

/** Number formats write 1,234.50: shows it with the separators in use. */
export function localNumber(text: string): string {
    const { decimal, group } = current();
    return decimal === '.' ? text : text.replace(/(?<=\d)[.,](?=\d)/g, mark => mark === '.' ? decimal : group);
}

function parseNumber(text: string): number | undefined {
    const { decimal, group } = current();
    const split = group === ',' ? ',' : group === '.' ? '\\.' : '[ \\u00a0\\u202f]';
    const point = decimal === ',' ? ',' : '\\.';
    const plain = text.startsWith('-') ? text.slice(1) : text;
    let digits: string | undefined;
    if (new RegExp(`^[1-9]\\d{0,2}(?:${split}\\d{3})+(?:${point}\\d+)?$`).test(plain)) {
        digits = plain.replace(new RegExp(split, 'g'), '').replace(decimal, '.');
    } else if (new RegExp(`^(?:0|[1-9]\\d*)(?:${point}\\d+)?$`).test(plain)) {
        digits = plain.replace(decimal, '.');
    } else if (/^(?:0|[1-9]\d*)\.\d+$/.test(plain)) {
        digits = plain;
    }
    return digits === undefined ? undefined : Number(digits) * (plain === text ? 1 : -1);
}

const SERIAL_START = 25569;
const DAY = 86400000;

/** The serial number of a real date; undefined for 31 February. */
function serial(year: number, month: number, day: number): number | undefined {
    const date = new Date(Date.UTC(year, month - 1, day));
    return year >= 1900 && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date.getTime() / DAY + SERIAL_START : undefined;
}

export interface TypedValue {
    readonly value: SpreadsheetValue;
    /** The format that shows the value as it was typed. */
    readonly numberFormat?: string;
}

/** What a typed text means, as in Excel: a number, a percentage, an amount of money, a date, a time, true or false, or the text itself. */
export function typedValue(text: string): TypedValue {
    if (!text) {
        return { value: null };
    }
    const trimmed = text.trim();
    const number = parseNumber(trimmed);
    if (number !== undefined) {
        const grouped = !/^-?\d+(?:[.,]\d+)?$/.test(trimmed) || Math.abs(number) >= 1000 && /^-?\d{1,3}[.,]\d{3}$/.test(trimmed);
        return { value: number, ...(grouped ? { numberFormat: number % 1 ? '#,##0.00' : '#,##0' } : {}) };
    }
    if (/^(?:true|false)$/i.test(trimmed)) {
        return { value: trimmed.toLowerCase() === 'true' };
    }
    if (trimmed.endsWith('%')) {
        const share = parseNumber(trimmed.slice(0, -1).trim());
        return share === undefined ? { value: text } : { value: Number((share / 100).toPrecision(15)), numberFormat: share % 1 ? '0.00%' : '0%' };
    }
    const money = /^(-?)([$€£])\s?([\d.,\u00a0\u202f ]+)$/.exec(trimmed) ?? /^(-?)([\d.,\u00a0\u202f ]+?)\s?([$€£])$/.exec(trimmed);
    if (money) {
        const before = /[$€£]/.test(money[2]);
        const [symbol, digits] = before ? [money[2], money[3]] : [money[3], money[2]];
        const amount = parseNumber(digits);
        const places = amount !== undefined && amount % 1 ? '#,##0.00' : '#,##0';
        const mark = symbol === '$' ? '$' : `[$${symbol}]`;
        return amount === undefined ? { value: text } : { value: money[1] ? -amount : amount, numberFormat: before ? `${mark}${places}` : `${places} ${mark}` };
    }
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(trimmed);
    const short = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(trimmed);
    if (iso) {
        const value = serial(Number(iso[1]), Number(iso[2]), Number(iso[3]));
        return value === undefined ? { value: text } : { value, numberFormat: 'yyyy-mm-dd' };
    }
    if (short) {
        const first = dayFirst(typeof navigator === 'undefined' ? 'en' : navigator.language);
        const value = serial(Number(short[3]), Number(short[first ? 2 : 1]), Number(short[first ? 1 : 2]));
        return value === undefined ? { value: text } : { value, numberFormat: first ? 'dd/mm/yyyy' : 'mm/dd/yyyy' };
    }
    const time = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(trimmed);
    return time ? { value: (Number(time[1]) * 60 + Number(time[2])) / 1440, numberFormat: 'hh:mm' } : { value: text };
}

/** The value of a text whose format is not kept: money, dates and times stay as they were written. */
export function plainInput(text: string): SpreadsheetValue {
    const { value, numberFormat } = typedValue(text);
    return numberFormat && !/^(?:#,##0(?:\.00)?|0(?:\.00)?%)$/.test(numberFormat) ? text : value;
}
