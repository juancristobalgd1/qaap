// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { type ChartKind, CHART_COLORS } from './spreadsheet-chart';

/** A chart ready to draw: texts and numbers already read from the cells. */
export interface ChartData {
    readonly kind: ChartKind;
    readonly title?: string;
    readonly labels: readonly string[];
    readonly series: readonly { readonly name: string; readonly color: string; readonly values: readonly (number | undefined)[]; readonly texts: readonly string[] }[];
}

const NS = 'http://www.w3.org/2000/svg';

function shape(parent: Element, name: string, attributes: Record<string, string | number>, text?: string): SVGElement {
    const element = document.createElementNS(NS, name);
    for (const [key, value] of Object.entries(attributes)) {
        element.setAttribute(key, typeof value === 'number' ? String(Math.round(value * 100) / 100) : value);
    }
    if (text !== undefined) {
        element.textContent = text;
    }
    parent.append(element);
    return element;
}

/** Round steps that cover a range of values, zero included. */
export function chartTicks(low: number, high: number, wanted = 5): number[] {
    const from = Math.min(0, low);
    const to = Math.max(0, high);
    const rough = ((to - from) || 1) / wanted;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 2.5, 5, 10].map(value => value * power).find(value => value >= rough * 0.999) ?? rough;
    const first = Math.floor(from / step + 1e-9);
    const last = Math.max(first + 1, Math.ceil(to / step - 1e-9));
    return Array.from({ length: last - first + 1 }, (_, index) => Number(((first + index) * step).toPrecision(12)));
}

export function shortNumber(value: number): string {
    const size = Math.abs(value);
    const units: [number, string][] = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e4, 'K']];
    const unit = units.find(([limit]) => size >= limit);
    const divided = unit ? value / (unit[1] === 'K' ? 1e3 : unit[0]) : value;
    return `${Number(divided.toFixed(size && size < 1 ? 3 : 1)).toLocaleString('en-US')}${unit?.[1] ?? ''}`;
}

const cut = (text: string, characters: number): string => text.length > characters ? `${text.slice(0, Math.max(1, characters - 1))}…` : text;

/** Draws a chart into an SVG of the given size. Colors of texts and lines come from the viewer's theme. */
export function drawChart(data: ChartData, width: number, height: number): SVGSVGElement {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', data.title ?? data.kind);
    svg.setAttribute('class', 'office-chart');
    let top = 12;
    if (data.title) {
        shape(svg, 'text', { x: 14, y: 24, class: 'office-chart-title' }, cut(data.title, Math.floor(width / 8)));
        top = 38;
    }
    const box: Box = { left: 14, top, right: width - 14, bottom: height - 12 };
    const [first] = data.series;
    if (!first || !data.labels.length) {
        return svg;
    }
    switch (data.kind) {
        case 'pie': case 'doughnut': ring(svg, data, box); break;
        case 'funnel': funnel(svg, data, box); break;
        case 'progress': progress(svg, data, box); break;
        case 'kpi': cards(svg, data, box); break;
        case 'status': board(svg, data, box); break;
        case 'timeline': timeline(svg, data, box); break;
        case 'bar': rows(svg, data, box); break;
        default: axes(svg, data, box);
    }
    return svg;
}

interface Box { left: number; top: number; right: number; bottom: number }

function legend(svg: Element, items: readonly { name: string; color: string }[], box: Box): void {
    let x = box.left;
    for (const { name, color } of items) {
        const label = cut(name, 22);
        const size = 24 + label.length * 6.2;
        if (x + size > box.right) {
            break;
        }
        shape(svg, 'rect', { x, y: box.bottom - 9, width: 9, height: 9, rx: 2, fill: color });
        shape(svg, 'text', { x: x + 13, y: box.bottom - 1, class: 'office-chart-label' }, label);
        x += size;
    }
    box.bottom -= 20;
}

const title = (element: Element, text: string): void => { shape(element, 'title', {}, text); };

function axes(svg: Element, data: ChartData, box: Box): void {
    const { kind, labels, series } = data;
    if (series.length > 1) {
        legend(svg, series, box);
    }
    const count = labels.length;
    const stacked = kind === 'stacked' || kind === 'percent';
    const totals = labels.map((_label, index) => series.reduce((sum, item) => sum + Math.abs(item.values[index] ?? 0), 0));
    const steps = kind === 'waterfall' ? running(series[0].values) : [];
    const all = kind === 'percent' ? [100] : stacked ? labels.flatMap((_label, index) => [
        series.reduce((sum, item) => sum + Math.max(0, item.values[index] ?? 0), 0), series.reduce((sum, item) => sum + Math.min(0, item.values[index] ?? 0), 0)])
        : kind === 'waterfall' ? steps.flatMap(step => [step.from, step.to]) : series.flatMap(item => item.values.filter((value): value is number => value !== undefined));
    const ticks = chartTicks(Math.min(...all, 0), Math.max(...all, 0), Math.max(2, Math.min(6, Math.floor((box.bottom - box.top) / 34))));
    const low = ticks[0];
    const high = ticks[ticks.length - 1];
    const text = ticks.map(tick => kind === 'percent' ? `${tick}%` : shortNumber(tick));
    const left = box.left + Math.max(...text.map(item => item.length)) * 6.4 + 8;
    const bottom = box.bottom - 18;
    const y = (value: number): number => bottom - (value - low) / (high - low) * (bottom - box.top);
    ticks.forEach((tick, index) => {
        shape(svg, 'line', { x1: left, x2: box.right, y1: y(tick), y2: y(tick), class: tick === 0 ? 'office-chart-axis' : 'office-chart-grid' });
        shape(svg, 'text', { x: left - 7, y: y(tick) + 4, 'text-anchor': 'end', class: 'office-chart-label' }, text[index]);
    });
    const slot = (box.right - left) / count;
    const every = Math.max(1, Math.ceil(count * 34 / (box.right - left)));
    labels.forEach((label, index) => {
        if (index % every === 0) {
            shape(svg, 'text', { x: left + slot * (index + 0.5), y: box.bottom - 2, 'text-anchor': 'middle', class: 'office-chart-label' }, cut(label, Math.max(3, Math.floor(slot * every / 6.4))));
        }
    });
    const bar = (index: number, from: number, to: number, offset: number, size: number, color: string, name: string, value: number): void => {
        const rect = shape(svg, 'rect', { x: left + slot * index + offset, y: Math.min(y(from), y(to)), width: Math.max(1, size), height: Math.max(1, Math.abs(y(from) - y(to))), rx: Math.min(3, size / 4), fill: color });
        title(rect, `${labels[index]}${name ? ` · ${name}` : ''}: ${value.toLocaleString('en-US')}`);
    };
    if (kind === 'waterfall') {
        steps.forEach((step, index) => {
            bar(index, step.from, step.to, slot * 0.18, slot * 0.64, step.to >= step.from ? CHART_COLORS[2] : CHART_COLORS[1], '', step.to - step.from);
            if (index + 1 < count) {
                shape(svg, 'line', { x1: left + slot * (index + 0.82), x2: left + slot * (index + 1.18), y1: y(step.to), y2: y(step.to), class: 'office-chart-axis' });
            }
        });
        return;
    }
    if (kind === 'line' || kind === 'area' || kind === 'scatter') {
        const amounts = labels.map(Number);
        const numeric = kind === 'scatter' && amounts.every(Number.isFinite) && Math.max(...amounts) > Math.min(...amounts);
        const x = (index: number): number => numeric ? left + 8 + (amounts[index] - Math.min(...amounts)) / (Math.max(...amounts) - Math.min(...amounts)) * (box.right - left - 16) : left + slot * (index + 0.5);
        for (const item of series) {
            const runs: [number, number][][] = [[]];
            item.values.forEach((value, index) => {
                if (value === undefined) {
                    runs.push([]);
                } else {
                    runs[runs.length - 1].push([x(index), y(value)]);
                }
            });
            for (const run of runs.filter(points => points.length)) {
                const path = run.map(([a, b], index) => `${index ? 'L' : 'M'}${a.toFixed(1)} ${b.toFixed(1)}`).join('');
                if (kind === 'area') {
                    shape(svg, 'path', { d: `${path}L${run[run.length - 1][0].toFixed(1)} ${y(0).toFixed(1)}L${run[0][0].toFixed(1)} ${y(0).toFixed(1)}Z`, fill: item.color, 'fill-opacity': 0.28 });
                }
                if (kind !== 'scatter') {
                    shape(svg, 'path', { d: path, fill: 'none', stroke: item.color, 'stroke-width': 2, 'stroke-linejoin': 'round' });
                }
            }
            item.values.forEach((value, index) => {
                if (value !== undefined && (kind === 'scatter' || count <= 40)) {
                    title(shape(svg, 'circle', { cx: x(index), cy: y(value), r: kind === 'scatter' ? 4 : 2.5, fill: item.color }), `${labels[index]} · ${item.name}: ${value.toLocaleString('en-US')}`);
                }
            });
        }
        return;
    }
    const size = stacked ? slot * 0.64 : slot * 0.72 / series.length;
    labels.forEach((_label, index) => {
        let up = 0;
        let down = 0;
        series.forEach((item, place) => {
            const value = item.values[index];
            if (value === undefined) {
                return;
            }
            const amount = kind === 'percent' ? Math.abs(value) / (totals[index] || 1) * 100 : value;
            if (stacked) {
                const from = amount < 0 ? down : up;
                bar(index, from, from + amount, slot * 0.18, size, item.color, item.name, value);
                if (amount < 0) { down += amount; } else { up += amount; }
            } else {
                bar(index, 0, amount, slot * 0.14 + size * place, size - 1, item.color, series.length > 1 ? item.name : '', value);
            }
        });
    });
}

/** Each value is a change on top of the ones before it. */
function running(values: readonly (number | undefined)[]): { from: number; to: number }[] {
    let total = 0;
    return values.map(value => {
        const from = total;
        total += value ?? 0;
        return { from, to: total };
    });
}

function labelWidth(labels: readonly string[], box: Box): number {
    return Math.min((box.right - box.left) * 0.36, Math.max(...labels.map(label => label.length)) * 6.4 + 10);
}

function rows(svg: Element, data: ChartData, box: Box): void {
    if (data.series.length > 1) {
        legend(svg, data.series, box);
    }
    const values = data.series.flatMap(item => item.values.filter((value): value is number => value !== undefined));
    const ticks = chartTicks(Math.min(...values, 0), Math.max(...values, 0), 4);
    const left = box.left + labelWidth(data.labels, box);
    const bottom = box.bottom - 16;
    const x = (value: number): number => left + (value - ticks[0]) / (ticks[ticks.length - 1] - ticks[0]) * (box.right - left - 8);
    for (const tick of ticks) {
        shape(svg, 'line', { x1: x(tick), x2: x(tick), y1: box.top, y2: bottom, class: tick === 0 ? 'office-chart-axis' : 'office-chart-grid' });
        shape(svg, 'text', { x: x(tick), y: box.bottom - 1, 'text-anchor': 'middle', class: 'office-chart-label' }, shortNumber(tick));
    }
    const slot = (bottom - box.top) / data.labels.length;
    const size = slot * 0.7 / data.series.length;
    data.labels.forEach((label, index) => {
        if (slot > 9) {
            shape(svg, 'text', { x: left - 7, y: box.top + slot * (index + 0.5) + 4, 'text-anchor': 'end', class: 'office-chart-label' }, cut(label, Math.floor((left - box.left) / 6.4)));
        }
        data.series.forEach((item, place) => {
            const value = item.values[index];
            if (value !== undefined) {
                title(shape(svg, 'rect', { x: Math.min(x(0), x(value)), y: box.top + slot * (index + 0.15) + size * place, width: Math.max(1, Math.abs(x(value) - x(0))), height: Math.max(1, size - 1), rx: Math.min(3, size / 4), fill: item.color }),
                    `${label}: ${value.toLocaleString('en-US')}`);
            }
        });
    });
}

function ring(svg: Element, data: ChartData, box: Box): void {
    const values = data.series[0].values.map(value => Math.max(0, value ?? 0));
    const total = values.reduce((sum, value) => sum + value, 0);
    const colors = data.labels.map((_label, index) => CHART_COLORS[index % CHART_COLORS.length]);
    const side = box.right - box.left > 300;
    const radius = Math.max(10, Math.min(box.bottom - box.top, (box.right - box.left) * (side ? 0.55 : 1)) / 2 - 4);
    const x = side ? box.left + radius + 4 : (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const hole = data.kind === 'doughnut' ? radius * 0.6 : 0;
    let angle = -Math.PI / 2;
    values.forEach((value, index) => {
        const sweep = total ? Math.min(value / total, 0.99999) * Math.PI * 2 : 0;
        if (!sweep) {
            return;
        }
        const point = (r: number, a: number): string => `${(x + r * Math.cos(a)).toFixed(2)} ${(y + r * Math.sin(a)).toFixed(2)}`;
        const large = sweep > Math.PI ? 1 : 0;
        const inner = hole ? `L${point(hole, angle + sweep)}A${hole} ${hole} 0 ${large} 0 ${point(hole, angle)}Z` : `L${x} ${y}Z`;
        title(shape(svg, 'path', { d: `M${point(radius, angle)}A${radius} ${radius} 0 ${large} 1 ${point(radius, angle + sweep)}${inner}`, fill: colors[index], class: 'office-chart-slice' }),
            `${data.labels[index]}: ${value.toLocaleString('en-US')} (${(value / total * 100).toFixed(1)}%)`);
        angle += sweep;
    });
    if (side) {
        const left = x + radius + 20;
        const visible = Math.min(data.labels.length, Math.floor((box.bottom - box.top) / 18));
        const start = y - visible * 9;
        for (let index = 0; index < visible; index++) {
            shape(svg, 'rect', { x: left, y: start + index * 18 + 4, width: 9, height: 9, rx: 2, fill: colors[index] });
            shape(svg, 'text', { x: left + 14, y: start + index * 18 + 12, class: 'office-chart-label' },
                `${cut(data.labels[index], Math.max(4, Math.floor((box.right - left - 56) / 6.4)))} ${total ? (values[index] / total * 100).toFixed(0) : 0}%`);
        }
    }
}

function funnel(svg: Element, data: ChartData, box: Box): void {
    const values = data.series[0].values.map(value => Math.max(0, value ?? 0));
    const most = Math.max(...values, 1);
    const left = box.left + labelWidth(data.labels, box);
    const slot = (box.bottom - box.top) / values.length;
    const middle = (left + box.right) / 2;
    values.forEach((value, index) => {
        const width = Math.max(2, value / most * (box.right - left));
        const y = box.top + slot * index;
        shape(svg, 'text', { x: left - 8, y: y + slot / 2 + 4, 'text-anchor': 'end', class: 'office-chart-label' }, cut(data.labels[index], Math.floor((left - box.left) / 6.4)));
        shape(svg, 'rect', { x: middle - width / 2, y: y + slot * 0.08, width, height: slot * 0.84, rx: 4, fill: CHART_COLORS[0], 'fill-opacity': 1 - index / values.length * 0.5 });
        shape(svg, 'text', { x: middle, y: y + slot / 2 + 4, 'text-anchor': 'middle', class: width > 50 ? 'office-chart-inside' : 'office-chart-label' }, shortNumber(value));
    });
}

function progress(svg: Element, data: ChartData, box: Box): void {
    const values = data.series[0].values.map(value => Math.max(0, value ?? 0));
    // Shares go to 100%; other amounts are measured against the largest one.
    const goal = Math.max(...values) <= 1 ? 1 : Math.max(...values) <= 100 ? 100 : Math.max(...values);
    const slot = Math.min(44, (box.bottom - box.top) / values.length);
    values.forEach((value, index) => {
        const y = box.top + slot * index;
        const share = value / goal;
        shape(svg, 'text', { x: box.left, y: y + 11, class: 'office-chart-label' }, cut(data.labels[index], Math.floor((box.right - box.left - 50) / 6.4)));
        shape(svg, 'text', { x: box.right, y: y + 11, 'text-anchor': 'end', class: 'office-chart-label' }, goal <= 100 ? `${Math.round(share * 100)}%` : shortNumber(value));
        const size = Math.max(3, Math.min(9, slot - 20));
        shape(svg, 'rect', { x: box.left, y: y + 17, width: box.right - box.left, height: size, rx: size / 2, class: 'office-chart-track' });
        shape(svg, 'rect', { x: box.left, y: y + 17, width: Math.max(size, share * (box.right - box.left)), height: size, rx: size / 2, fill: CHART_COLORS[0] });
    });
}

/** One card per number column: its last value, and the change from the one before. */
function cards(svg: Element, data: ChartData, box: Box): void {
    const items = data.series.length > 1 ? data.series.map(item => ({ name: item.name, values: item.values.filter((value): value is number => value !== undefined) }))
        : data.labels.map((label, index) => ({ name: label, values: [data.series[0].values[index] ?? 0] }));
    const columns = Math.max(1, Math.min(items.length, Math.floor((box.right - box.left) / 120)));
    const lines = Math.ceil(items.length / columns);
    const width = (box.right - box.left - (columns - 1) * 8) / columns;
    const height = Math.min(86, (box.bottom - box.top - (lines - 1) * 8) / lines);
    items.forEach((item, index) => {
        const x = box.left + (index % columns) * (width + 8);
        const y = box.top + Math.floor(index / columns) * (height + 8);
        const value = item.values[item.values.length - 1] ?? 0;
        const before = item.values[item.values.length - 2];
        shape(svg, 'rect', { x, y, width, height, rx: 8, class: 'office-chart-card' });
        shape(svg, 'text', { x: x + 10, y: y + 18, class: 'office-chart-label' }, cut(item.name, Math.floor((width - 20) / 6.4)));
        shape(svg, 'text', { x: x + 10, y: y + Math.min(44, height - 8), class: 'office-chart-number' }, shortNumber(value));
        if (before && height > 60) {
            const change = (value - before) / Math.abs(before) * 100;
            shape(svg, 'text', { x: x + 10, y: y + 64, fill: change >= 0 ? CHART_COLORS[2] : CHART_COLORS[1], class: 'office-chart-change' }, `${change >= 0 ? '▲' : '▼'} ${Math.abs(change).toFixed(1)}%`);
        }
    });
}

/** The rows of a table as cards, one column per status. */
function board(svg: Element, data: ChartData, box: Box): void {
    const states = Array.from(new Set(data.series[0].texts.filter(Boolean))).slice(0, 6);
    const width = (box.right - box.left - (states.length - 1) * 8) / Math.max(1, states.length);
    states.forEach((state, index) => {
        const x = box.left + index * (width + 8);
        const items = data.labels.filter((_label, row) => data.series[0].texts[row] === state);
        const color = CHART_COLORS[index % CHART_COLORS.length];
        shape(svg, 'rect', { x, y: box.top, width, height: 3, rx: 1.5, fill: color });
        shape(svg, 'text', { x, y: box.top + 19, class: 'office-chart-change' }, `${cut(state, Math.floor((width - 24) / 6.6))} ${items.length}`);
        const visible = Math.max(0, Math.floor((box.bottom - box.top - 28) / 28));
        items.slice(0, visible).forEach((item, row) => {
            const more = row === visible - 1 && items.length > visible;
            shape(svg, 'rect', { x, y: box.top + 28 + row * 28, width, height: 23, rx: 6, class: 'office-chart-card' });
            shape(svg, 'text', { x: x + 8, y: box.top + 43 + row * 28, class: 'office-chart-label' }, more ? `+${items.length - row}` : cut(item, Math.floor((width - 14) / 6.4)));
        });
    });
}

function timeline(svg: Element, data: ChartData, box: Box): void {
    const starts = data.series[0].values;
    // A second column of later dates is an end; anything else is a length in days.
    const spans = data.labels.map((_label, index) => {
        const from = starts[index];
        const second = data.series[1]?.values[index];
        return from === undefined || second === undefined ? undefined : { from, to: second >= from && from > 1000 ? second + 1 : from + second };
    });
    const known = spans.filter((span): span is { from: number; to: number } => !!span);
    if (!known.length) {
        return;
    }
    const low = Math.min(...known.map(span => span.from));
    const high = Math.max(...known.map(span => span.to), low + 1);
    const left = box.left + labelWidth(data.labels, box);
    const bottom = box.bottom - 16;
    const x = (value: number): number => left + (value - low) / (high - low) * (box.right - left);
    const steps = Math.max(2, Math.min(6, Math.floor((box.right - left) / 70)));
    for (let index = 0; index <= steps; index++) {
        const value = low + (high - low) * index / steps;
        const label = low > 1000 ? new Date(Math.round(value - 25569) * 86400000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : shortNumber(value);
        shape(svg, 'line', { x1: x(value), x2: x(value), y1: box.top, y2: bottom, class: 'office-chart-grid' });
        shape(svg, 'text', { x: x(value), y: box.bottom - 1, 'text-anchor': index === steps ? 'end' : index ? 'middle' : 'start', class: 'office-chart-label' }, label);
    }
    const slot = (bottom - box.top) / data.labels.length;
    spans.forEach((span, index) => {
        shape(svg, 'text', { x: left - 7, y: box.top + slot * (index + 0.5) + 4, 'text-anchor': 'end', class: 'office-chart-label' }, cut(data.labels[index], Math.floor((left - box.left) / 6.4)));
        if (span) {
            shape(svg, 'rect', { x: x(span.from), y: box.top + slot * (index + 0.2), width: Math.max(3, x(span.to) - x(span.from)), height: slot * 0.6, rx: 4, fill: CHART_COLORS[index % 3] });
        }
    });
}

/** A chart inside one cell. */
export function drawSparkline(values: readonly (number | undefined)[], columns: boolean, color: string, width: number, height: number): SVGSVGElement {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('aria-hidden', 'true');
    const known = values.filter((value): value is number => value !== undefined);
    const low = columns ? Math.min(0, ...known) : Math.min(...known);
    const high = columns ? Math.max(0, ...known) : Math.max(...known);
    const y = (value: number): number => height - 3 - (value - low) / ((high - low) || 1) * (height - 6);
    const slot = width / Math.max(1, values.length);
    if (columns) {
        values.forEach((value, index) => value !== undefined && shape(svg, 'rect', { x: slot * index + slot * 0.15, y: Math.min(y(0), y(value)), width: Math.max(1, slot * 0.7), height: Math.max(1, Math.abs(y(0) - y(value))), fill: color }));
    } else if (known.length) {
        const points = values.flatMap((value, index) => value === undefined ? [] : [`${(slot * (index + 0.5)).toFixed(1)},${y(value).toFixed(1)}`]);
        shape(svg, 'polyline', { points: points.join(' '), fill: 'none', stroke: color, 'stroke-width': 1.5, 'stroke-linejoin': 'round' });
    }
    return svg;
}
