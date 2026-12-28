// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { Worksheet } from 'exceljs';
import { SPREADSHEET_CHARTS, type SpreadsheetChart } from '@theia/qaap-shared-core/lib/common/qaap-spreadsheet-edit';
import { cellAddress, type GridRange, parseRange } from './spreadsheet-grid';
import { CHART_RELATION, CHART_TYPE, DRAWING_TYPE, escapeXml, extrasOf, type PackagePart, unescapeXml, xmlAttribute } from './spreadsheet-package';

/** Charts Excel has natively. */
export type NativeChart = Exclude<SpreadsheetChart, ViewChart>;
/** Views Qaap draws itself. The file holds the closest Excel chart, with the view's name in the frame's description. */
export type ViewChart = 'timeline' | 'status' | 'kpi' | 'funnel' | 'progress' | 'waterfall';
export type ChartKind = SpreadsheetChart;
export const CHART_KINDS: readonly ChartKind[] = SPREADSHEET_CHARTS;

export interface ChartReference { readonly sheet: string; readonly range: GridRange }
export interface ChartSeries {
    readonly name?: string | ChartReference;
    readonly categories?: ChartReference;
    readonly values?: ChartReference;
    readonly color?: string;
}
/** Position in cells, with pixel offsets inside the first and last cell. */
export interface DrawingAnchor { readonly fromRow: number; readonly fromColumn: number; readonly toRow: number; readonly toColumn: number;
    readonly fromX: number; readonly fromY: number; readonly toX: number; readonly toY: number }
export interface SheetDrawing {
    /** Place among the drawing's anchors: the handle to move or delete it. */
    readonly index: number;
    readonly anchor: DrawingAnchor;
    readonly chart?: { readonly kind?: ChartKind; readonly title?: string; readonly series: readonly ChartSeries[] };
    readonly image?: { readonly data: Uint8Array; readonly type: string };
}

const EMU = 9525;
const VIEW_PREFIX = 'qaap-view:';
export const CHART_COLORS = ['#4a86e8', '#d9703a', '#3f9d7c', '#d9a62b', '#8b6fd1', '#c8527f', '#4fa3b5', '#8a8f98'];
const ANCHORS = /<(?:\w+:)?(twoCellAnchor|oneCellAnchor|absoluteAnchor)\b[\s\S]*?<\/(?:\w+:)?\1>/g;

function inner(xml: string, name: string): string | undefined {
    return new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml)?.[1];
}

function open(xml: string, name: string): string | undefined {
    return new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>`).exec(xml)?.[0];
}

function position(xml: string | undefined): { row: number; column: number; x: number; y: number } {
    const number = (name: string): number => Number(xml && inner(xml, name)) || 0;
    return { row: number('row') + 1, column: number('col') + 1, x: number('colOff') / EMU, y: number('rowOff') / EMU };
}

export function parseReference(text: string | undefined): ChartReference | undefined {
    const match = text && /^(?:'((?:[^']|'')+)'|([^'!]+))!\$?([A-Z]+)\$?(\d+)(?::\$?([A-Z]+)\$?(\d+))?$/i.exec(unescapeXml(text).trim());
    const range = match && parseRange(match[5] ? `${match[3]}${match[4]}:${match[5]}${match[6]}` : `${match[3]}${match[4]}`);
    return match && range ? { sheet: match[1]?.replace(/''/g, "'") ?? match[2], range } : undefined;
}

export function printReference({ sheet, range }: ChartReference): string {
    const absolute = (row: number, column: number): string => cellAddress({ row, column }).replace(/([A-Z]+)(\d+)/, '$$$1$$$2');
    const first = absolute(range.top, range.left);
    const last = absolute(range.bottom, range.right);
    return `'${sheet.replace(/'/g, "''")}'!${first}${first === last ? '' : `:${last}`}`;
}

function kindOf(xml: string): NativeChart | undefined {
    if (open(xml, 'barChart') || open(xml, 'bar3DChart')) {
        const grouping = xmlAttribute(open(xml, 'grouping') ?? '', 'val');
        return grouping === 'percentStacked' ? 'percent' : grouping === 'stacked' ? 'stacked' : xmlAttribute(open(xml, 'barDir') ?? '', 'val') === 'bar' ? 'bar' : 'column';
    }
    const names: [string, NativeChart][] = [['lineChart', 'line'], ['line3DChart', 'line'], ['areaChart', 'area'], ['area3DChart', 'area'],
        ['doughnutChart', 'doughnut'], ['pieChart', 'pie'], ['pie3DChart', 'pie'], ['scatterChart', 'scatter']];
    return names.find(([name]) => open(xml, name))?.[1];
}

function readChart(xml: string, view: string | undefined): SheetDrawing['chart'] {
    const plot = inner(xml, 'plotArea') ?? '';
    const heading = xml.slice(0, xml.indexOf('plotArea') >>> 0);
    const title = Array.from((inner(heading, 'title') ?? '').matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g), match => unescapeXml(match[1])).join('');
    const series = Array.from(plot.matchAll(/<(?:\w+:)?ser\b[^>]*>([\s\S]*?)<\/(?:\w+:)?ser>/g), ([, ser]): ChartSeries => {
        const formula = (name: string): ChartReference | undefined => parseReference(inner(inner(ser, name) ?? '', 'f'));
        const name = formula('tx') ?? unescapeXml(inner(inner(ser, 'tx') ?? '', 'v') ?? '');
        const fill = /^[\s\S]*?<(?:\w+:)?spPr\b[\s\S]*?srgbClr val="([\da-f]{6})"/i.exec(ser.split(/<(?:\w+:)?(?:cat|val|xVal|yVal|dPt)\b/)[0])?.[1];
        return { ...(name ? { name } : {}), categories: formula('cat') ?? formula('xVal'), values: formula('val') ?? formula('yVal'), ...(fill ? { color: `#${fill}` } : {}) };
    });
    return { kind: view && (CHART_KINDS as readonly string[]).includes(view) ? view as ChartKind : kindOf(plot), ...(title ? { title } : {}), series };
}

const drawingText = (part: PackagePart): string => part.data as string;

/** The charts and images of a sheet, in file order. */
export function drawingsOf(sheet: Worksheet): SheetDrawing[] {
    const { drawing } = extrasOf(sheet);
    if (!drawing || typeof drawing.data !== 'string') {
        return [];
    }
    return Array.from(drawing.data.matchAll(ANCHORS), ([xml], index): SheetDrawing => {
        const from = position(inner(xml, 'from'));
        const end = inner(xml, 'to');
        const extent = open(xml, 'ext') ?? '';
        const to = end ? position(end) : { row: from.row, column: from.column, x: from.x + (Number(xmlAttribute(extent, 'cx')) || 4_572_000) / EMU, y: from.y + (Number(xmlAttribute(extent, 'cy')) || 2_743_200) / EMU };
        const anchor = { fromRow: from.row, fromColumn: from.column, fromX: from.x, fromY: from.y, toRow: to.row, toColumn: to.column, toX: to.x, toY: to.y };
        const related = (id: string | undefined): PackagePart | undefined => drawing.relations.find(relation => relation.id === id)?.part;
        const chart = related(xmlAttribute(open(xml, 'chart') ?? '', '\\w+:id'));
        if (chart && typeof chart.data === 'string') {
            const description = xmlAttribute(open(xml, 'cNvPr') ?? '', 'descr');
            return { index, anchor, chart: readChart(chart.data, description?.startsWith(VIEW_PREFIX) ? description.slice(VIEW_PREFIX.length) : undefined) };
        }
        const image = related(xmlAttribute(open(xml, 'blip') ?? '', '\\w+:embed'));
        return { index, anchor, ...(image && typeof image.data !== 'string' ? { image: { data: image.data, type: image.contentType } } : {}) };
    });
}

function mark(name: string, { row, column, x, y }: { row: number; column: number; x: number; y: number }): string {
    return `<xdr:${name}><xdr:col>${column - 1}</xdr:col><xdr:colOff>${Math.round(x * EMU)}</xdr:colOff><xdr:row>${row - 1}</xdr:row><xdr:rowOff>${Math.round(y * EMU)}</xdr:rowOff></xdr:${name}>`;
}

function anchorMarks(anchor: DrawingAnchor): string {
    return mark('from', { row: anchor.fromRow, column: anchor.fromColumn, x: anchor.fromX, y: anchor.fromY }) + mark('to', { row: anchor.toRow, column: anchor.toColumn, x: anchor.toX, y: anchor.toY });
}

const XDR = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';

/** The Excel chart a view is stored as. */
const STORED_AS: Record<ViewChart, NativeChart> = { timeline: 'stacked', status: 'column', kpi: 'column', funnel: 'bar', progress: 'bar', waterfall: 'column' };

function chartXml(kind: ChartKind, title: string | undefined, series: readonly ChartSeries[]): string {
    const native = kind in STORED_AS ? STORED_AS[kind as ViewChart] : kind as NativeChart;
    const horizontal = native === 'bar' || kind === 'timeline';
    const round = native === 'doughnut' || native === 'pie';
    const paint = (color: string): string => `<a:solidFill><a:srgbClr val="${color.slice(1).toUpperCase()}"/></a:solidFill>`;
    const ref = (reference: ChartReference): string => `<c:f>${escapeXml(printReference(reference))}</c:f>`;
    const sers = series.map((item, index) => {
        const color = item.color ?? CHART_COLORS[index % CHART_COLORS.length];
        const name = item.name === undefined ? '' : typeof item.name === 'string' ? `<c:tx><c:v>${escapeXml(item.name)}</c:v></c:tx>` : `<c:tx><c:strRef>${ref(item.name)}</c:strRef></c:tx>`;
        const shape = round ? '' : kind === 'timeline' && !index ? '<c:spPr><a:noFill/></c:spPr>'
            : native === 'line' || native === 'scatter' ? `<c:spPr><a:ln w="28575">${paint(color)}</a:ln></c:spPr>` : `<c:spPr>${paint(color)}</c:spPr>`;
        const points = !round || !item.values ? '' : Array.from({ length: Math.min(40, item.values.range.bottom - item.values.range.top + 1) }, (_, point) =>
            `<c:dPt><c:idx val="${point}"/><c:bubble3D val="0"/><c:spPr>${paint(CHART_COLORS[point % CHART_COLORS.length])}</c:spPr></c:dPt>`).join('');
        const invert = native === 'column' || native === 'bar' || native === 'stacked' || native === 'percent' ? '<c:invertIfNegative val="0"/>' : '';
        const symbol = native === 'line' || native === 'scatter' ? '<c:marker><c:symbol val="none"/></c:marker>' : '';
        const [cat, val] = native === 'scatter' ? ['xVal', 'yVal'] : ['cat', 'val'];
        return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>${name}${shape}${invert}${symbol}${points}`
            + `${item.categories ? `<c:${cat}><c:${native === 'scatter' ? 'numRef' : 'strRef'}>${ref(item.categories)}</c:${native === 'scatter' ? 'numRef' : 'strRef'}></c:${cat}>` : ''}`
            + `${item.values ? `<c:${val}><c:numRef>${ref(item.values)}</c:numRef></c:${val}>` : ''}${native === 'line' ? '<c:smooth val="0"/>' : ''}</c:ser>`;
    }).join('');
    const axes = '<c:axId val="111111111"/><c:axId val="222222222"/>';
    const grouping = native === 'stacked' ? 'stacked' : native === 'percent' ? 'percentStacked' : 'clustered';
    const body = native === 'line' ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${sers}<c:marker val="1"/>${axes}</c:lineChart>`
        : native === 'area' ? `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${sers}${axes}</c:areaChart>`
            : native === 'scatter' ? `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${sers}${axes}</c:scatterChart>`
                : native === 'pie' ? `<c:pieChart><c:varyColors val="1"/>${sers}<c:firstSliceAng val="0"/></c:pieChart>`
                    : native === 'doughnut' ? `<c:doughnutChart><c:varyColors val="1"/>${sers}<c:firstSliceAng val="0"/><c:holeSize val="60"/></c:doughnutChart>`
                        : `<c:barChart><c:barDir val="${horizontal ? 'bar' : 'col'}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${sers}<c:gapWidth val="60"/>`
                            + `${grouping === 'clustered' ? '' : '<c:overlap val="100"/>'}${axes}</c:barChart>`;
    const axis = (tag: string, id: string, cross: string, side: string, extra: string): string => `<c:${tag}><c:axId val="${id}"/><c:scaling><c:orientation val="${tag === 'catAx' && horizontal ? 'maxMin' : 'minMax'}"/></c:scaling>`
        + `<c:delete val="0"/><c:axPos val="${side}"/>${extra}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cross}"/></c:${tag}>`;
    const scales = round ? '' : axis(native === 'scatter' ? 'valAx' : 'catAx', '111111111', '222222222', horizontal ? 'l' : 'b', '') + axis('valAx', '222222222', '111111111', horizontal ? 'b' : 'l', '<c:majorGridlines/>');
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:chart>`
        + `${title ? `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr lang="en-US" sz="1200" b="1"/><a:t>${escapeXml(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>` : ''}`
        + `<c:autoTitleDeleted val="${title ? 0 : 1}"/><c:plotArea><c:layout/>${body}${scales}</c:plotArea>`
        + `${series.length > 1 || round ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>' : ''}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
}

export function addChart(sheet: Worksheet, kind: ChartKind, title: string | undefined, series: readonly ChartSeries[], anchor: DrawingAnchor): void {
    const extra = extrasOf(sheet);
    const base = extra.drawing ?? { path: 'xl/drawings/drawing1.xml', contentType: DRAWING_TYPE, data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="${XDR}" xmlns:a="${A}"></xdr:wsDr>`, relations: [] };
    const xml = drawingText(base);
    const used = new Set(base.relations.map(relation => relation.id));
    let number = base.relations.length + 1;
    while (used.has(`rIdQ${number}`)) {
        number++;
    }
    const shapes = Math.max(1, ...Array.from(xml.matchAll(/<(?:\w+:)?cNvPr\b[^>]*>/g), ([tag]) => Number(xmlAttribute(tag, 'id')) || 0)) + 1;
    const view = kind in STORED_AS ? ` descr="${VIEW_PREFIX}${kind}"` : '';
    const frame = `<xdr:twoCellAnchor xmlns:xdr="${XDR}" xmlns:a="${A}">${anchorMarks(anchor)}<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${shapes}" name="Chart ${shapes}"${view}/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>`
        + `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rIdQ${number}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
    const chart: PackagePart = { path: 'xl/charts/chart1.xml', contentType: CHART_TYPE, data: chartXml(kind, title, series), relations: [] };
    extra.drawing = { ...base, relations: [...base.relations, { id: `rIdQ${number}`, type: CHART_RELATION, part: chart }], data: xml.replace(/<\/((?:\w+:)?)wsDr>\s*$|<((?:\w+:)?wsDr)\b([^>]*)\/>\s*$/, (end, prefix, name, attributes) =>
        name ? `<${name}${attributes}>${frame}</${name}>` : `${frame}</${prefix}wsDr>`) };
}

export function changeDrawing(sheet: Worksheet, index: number, anchor: DrawingAnchor | undefined): void {
    const extra = extrasOf(sheet);
    const anchors = extra.drawing && Array.from(drawingText(extra.drawing).matchAll(ANCHORS));
    const target = anchors?.[index];
    if (!extra.drawing || !target || !anchors) {
        throw new Error('No such chart or image.');
    }
    if (!anchor && anchors.length === 1) {
        extra.drawing = undefined;
        return;
    }
    let replacement = '';
    if (anchor) {
        const body = target[0].replace(/^<[^>]*>/, '').replace(/<\/[^>]*>$/, '')
            .replace(/<(?:\w+:)?(from|to)\b[^>]*>[\s\S]*?<\/(?:\w+:)?\1>/g, '')
            .replace(target[1] === 'twoCellAnchor' ? /$^/ : /^\s*(?:<(?:\w+:)?pos\b[^>]*\/>)?\s*<(?:\w+:)?ext\b[^>]*\/>/, '');
        const prefix = /^<(\w+:)?/.exec(target[0])?.[1] ?? '';
        replacement = `<${prefix}twoCellAnchor xmlns:xdr="${XDR}">${anchorMarks(anchor)}${body}</${prefix}twoCellAnchor>`;
    }
    const xml = drawingText(extra.drawing);
    extra.drawing = { ...extra.drawing, data: xml.slice(0, target.index) + replacement + xml.slice(target.index + target[0].length) };
}

/** Rewrites the cell references of every chart and sparkline of a sheet, and moves its anchors. Parts are copied, never changed in place. */
export function mapDrawingReferences(sheet: Worksheet, change: (formula: string) => string, move?: (axis: 'row' | 'column', index: number) => number): void {
    const extra = extrasOf(sheet);
    const formulas = (xml: string): string => xml.replace(/(<(?:\w+:)?f>)([\s\S]*?)(<\/(?:\w+:)?f>)/g, (_all, start, body, end) => `${start}${escapeXml(change(unescapeXml(body)))}${end}`);
    if (extra.drawing) {
        const anchors = move ? drawingText(extra.drawing).replace(ANCHORS, xml => xml.replace(/<((?:\w+:)?)(row|col)>(\d+)</g, (_all, prefix, name, value) =>
            `<${prefix}${name}>${Math.max(0, move(name === 'row' ? 'row' : 'column', Number(value) + 1) - 1)}<`)) : drawingText(extra.drawing);
        extra.drawing = { ...extra.drawing, data: anchors, relations: extra.drawing.relations.map(relation => relation.part && /\/chart$/.test(relation.type) && typeof relation.part.data === 'string'
            ? { ...relation, part: { ...relation.part, data: formulas(relation.part.data) } } : relation) };
    }
    if (extra.sparklines) {
        extra.sparklines = formulas(extra.sparklines).replace(/<((?:\w+:)?)sqref>([^<]*)</g, (_all, prefix, cell) => {
            const range = parseRange(cell);
            return range && move ? `<${prefix}sqref>${cellAddress({ row: move('row', range.top), column: move('column', range.left) })}<` : `<${prefix}sqref>${cell}<`;
        });
    }
}

export interface Sparkline { readonly cell: string; readonly source: ChartReference; readonly column: boolean; readonly color: string }

export function sparklinesOf(sheet: Worksheet): Sparkline[] {
    return Array.from((extrasOf(sheet).sparklines ?? '').matchAll(/<(?:\w+:)?sparklineGroup\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?sparklineGroup>/g)).flatMap(([, attributes, body]) => {
        const color = /colorSeries[^>]*rgb="(?:[\da-f]{2})?([\da-f]{6})"/i.exec(body)?.[1];
        return Array.from(body.matchAll(/<(?:\w+:)?sparkline>([\s\S]*?)<\/(?:\w+:)?sparkline>/g)).flatMap(([, item]) => {
            const source = parseReference(inner(item, 'f'));
            const cell = inner(item, 'sqref');
            return source && cell ? [{ cell, source, column: / type="column"/.test(attributes), color: color ? `#${color}` : CHART_COLORS[0] }] : [];
        });
    });
}

export function setSparkline(sheet: Worksheet, cell: string, source: ChartReference | undefined, column = false): void {
    const extra = extrasOf(sheet);
    let xml = (extra.sparklines ?? '').replace(/<((?:\w+:)?)sparkline>(?:(?!<\/(?:\w+:)?sparkline>)[\s\S])*<\/\1sparkline>/g, item => inner(item, 'sqref') === cell ? '' : item)
        .replace(/<((?:\w+:)?)sparklineGroup\b[^>]*>(?:(?!<\/(?:\w+:)?sparklineGroup>)[\s\S])*<\/\1sparklineGroup>/g, group => /<(?:\w+:)?sparkline>/.test(group) ? group : '');
    if (source) {
        const group = `<x14:sparklineGroup${column ? ' type="column"' : ''} displayEmptyCellsAs="gap"><x14:colorSeries rgb="FF${CHART_COLORS[0].slice(1).toUpperCase()}"/><x14:sparklines><x14:sparkline>`
            + `<xm:f>${escapeXml(printReference(source))}</xm:f><xm:sqref>${cell}</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup>`;
        xml = /<\/(?:\w+:)?sparklineGroups>/.test(xml) ? xml.replace(/<\/(?:\w+:)?sparklineGroups>/, end => group + end)
            : '<ext uri="{05C60535-1F16-4fd2-B633-F4F36F0B64E0}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main">'
                + `<x14:sparklineGroups>${group}</x14:sparklineGroups></ext>`;
    }
    extra.sparklines = /<(?:\w+:)?sparkline>/.test(xml) ? xml : undefined;
}
