// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { Workbook, type Worksheet } from 'exceljs';
import JSZip = require('jszip');

/*
 * ExcelJS drops charts and sparklines and rewrites images. The drawing of each sheet is therefore taken out of the file
 * before ExcelJS loads it, kept as its original XML and binary parts, and put back after ExcelJS writes.
 */

export interface PackageRelation {
    readonly id: string;
    readonly type: string;
    /** The part it points to, or the raw target of an external relation. */
    readonly part?: PackagePart;
    readonly target?: string;
}
export interface PackagePart {
    /** Absolute path in the archive, without the leading slash. */
    readonly path: string;
    readonly contentType: string;
    data: string | Uint8Array;
    readonly relations: PackageRelation[];
}
/** What ExcelJS cannot hold for one sheet. */
export interface SheetExtras {
    drawing?: PackagePart;
    /** The `<ext>` element with the sheet's sparkline groups. */
    sparklines?: string;
}

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const EMPTY_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
export const DRAWING_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml';
export const CHART_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml';
export const CHART_RELATION = `${REL}/chart`;
const MAX_PARTS = 400;

const extras = new WeakMap<Worksheet, SheetExtras>();

export function extrasOf(sheet: Worksheet): SheetExtras {
    let value = extras.get(sheet);
    if (!value) {
        value = {};
        extras.set(sheet, value);
    }
    return value;
}

export function escapeXml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function unescapeXml(text: string): string {
    const names: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, name) =>
        hex ? String.fromCodePoint(parseInt(hex, 16)) : decimal ? String.fromCodePoint(Number(decimal)) : names[name] ?? whole);
}

export function xmlAttribute(tag: string, name: string): string | undefined {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
    return match ? unescapeXml(match[1] ?? match[2]) : undefined;
}

function resolvePath(base: string, target: string): string {
    const parts = target.startsWith('/') ? [] : base.split('/').slice(0, -1);
    for (const part of target.split('/')) {
        if (part === '..') {
            parts.pop();
        } else if (part && part !== '.') {
            parts.push(part);
        }
    }
    return parts.join('/');
}

function relationsPath(path: string): string {
    return path.replace(/([^/]+)$/, '_rels/$1.rels');
}

async function text(zip: JSZip, path: string): Promise<string | undefined> {
    return zip.file(path)?.async('string');
}

interface RawRelation { readonly tag: string; readonly id: string; readonly type: string; readonly target: string; readonly external: boolean }

async function relationsOf(zip: JSZip, path: string): Promise<RawRelation[]> {
    const xml = await text(zip, relationsPath(path)) ?? '';
    return Array.from(xml.matchAll(/<(?:\w+:)?Relationship\s[^>]*>/g), ([tag]) => ({
        tag, id: xmlAttribute(tag, 'Id') ?? '', type: xmlAttribute(tag, 'Type') ?? '', target: xmlAttribute(tag, 'Target') ?? '',
        external: xmlAttribute(tag, 'TargetMode') === 'External',
    }));
}

/** Path of each sheet's part, by sheet name. */
async function sheetPaths(zip: JSZip): Promise<Map<string, string>> {
    const xml = await text(zip, 'xl/workbook.xml') ?? '';
    const relations = new Map((await relationsOf(zip, 'xl/workbook.xml')).map(relation => [relation.id, relation]));
    const paths = new Map<string, string>();
    for (const [tag] of xml.matchAll(/<(?:\w+:)?sheet\s[^>]*>/g)) {
        const relation = relations.get(xmlAttribute(tag, '\\w+:id') ?? '');
        const name = xmlAttribute(tag, 'name');
        if (relation && name) {
            paths.set(name, resolvePath('xl/workbook.xml', relation.target));
        }
    }
    return paths;
}

async function readPart(zip: JSZip, path: string, types: string, seen: Map<string, PackagePart>): Promise<PackagePart | undefined> {
    const known = seen.get(path);
    if (known) {
        return known;
    }
    const file = zip.file(path);
    if (!file || seen.size >= MAX_PARTS) {
        return undefined;
    }
    const override = Array.from(types.matchAll(/<(?:\w+:)?Override\s[^>]*>/g), ([tag]) => tag).find(tag => xmlAttribute(tag, 'PartName')?.toLowerCase() === `/${path}`.toLowerCase());
    const extension = path.split('.').pop()!.toLowerCase();
    const fallback = Array.from(types.matchAll(/<(?:\w+:)?Default\s[^>]*>/g), ([tag]) => tag).find(tag => xmlAttribute(tag, 'Extension')?.toLowerCase() === extension);
    const part: PackagePart = {
        path, relations: [], data: /\.xml$/i.test(path) ? await file.async('string') : await file.async('uint8array'),
        contentType: (override ?? fallback) && xmlAttribute((override ?? fallback)!, 'ContentType') || (/\/charts\/chart[^/]*\.xml$/i.test(path) ? CHART_TYPE : 'application/octet-stream'),
    };
    seen.set(path, part);
    for (const relation of await relationsOf(zip, path)) {
        if (relation.external) {
            part.relations.push({ id: relation.id, type: relation.type, target: relation.target });
        } else {
            const child = await readPart(zip, resolvePath(path, relation.target), types, seen);
            if (child) {
                part.relations.push({ id: relation.id, type: relation.type, part: child });
            }
        }
    }
    return part;
}

/** Loads a workbook with its drawings and sparklines set aside; `entries` are the archive's file names. */
export async function openWorkbook(data: ArrayBuffer): Promise<{ readonly book: Workbook; readonly entries: readonly string[] }> {
    const zip = await JSZip.loadAsync(data);
    const entries = Object.keys(zip.files);
    const found = new Map<string, SheetExtras>();
    let bytes = data;
    if (entries.some(name => /^xl\/drawings\//i.test(name)) || entries.some(name => /^xl\/worksheets\//i.test(name))) {
        const types = await text(zip, '[Content_Types].xml') ?? '';
        const parts = new Map<string, PackagePart>();
        let changed = false;
        for (const [name, path] of await sheetPaths(zip)) {
            const xml = await text(zip, path);
            if (!xml) {
                continue;
            }
            const extra: SheetExtras = {};
            const sparklines = Array.from(xml.matchAll(/<ext\b[^>]*>[\s\S]*?<\/ext>/g), ([ext]) => ext).find(ext => /sparklineGroups/.test(ext));
            if (sparklines) {
                extra.sparklines = withNamespaces(sparklines);
            }
            const tag = /<(?:(?!legacy)\w+:)?drawing\s[^>]*?(?:\/>|>\s*<\/(?:\w+:)?drawing>)/.exec(xml)?.[0];
            const relation = tag && (await relationsOf(zip, path)).find(item => item.id === xmlAttribute(tag, '\\w+:id'));
            if (tag && relation) {
                extra.drawing = await readPart(zip, resolvePath(path, relation.target), types, parts);
                zip.file(path, xml.replace(tag, ''));
                zip.file(relationsPath(path), (await text(zip, relationsPath(path)))!.replace(relation.tag, ''));
                changed = true;
            }
            found.set(name, extra);
        }
        if (changed) {
            for (const path of parts.keys()) {
                if (/^xl\/(?:drawings|charts)\//i.test(path)) {
                    zip.remove(path);
                    zip.remove(relationsPath(path));
                }
            }
            const kept = Array.from(parts.keys()).filter(path => zip.file(path) === null).map(path => `/${path}`.toLowerCase());
            zip.file('[Content_Types].xml', types.replace(/<(?:\w+:)?Override\s[^>]*>/g, tag => kept.includes(xmlAttribute(tag, 'PartName')?.toLowerCase() ?? '') ? '' : tag));
            bytes = await zip.generateAsync({ type: 'arraybuffer' });
        }
    }
    const book = new Workbook();
    await book.xlsx.load(bytes);
    book.eachSheet(sheet => {
        const extra = found.get(sheet.name);
        if (extra) {
            extras.set(sheet, extra);
        }
    });
    return { book, entries: entries.filter(name => !/^xl\/(?:charts\/|drawings\/(?!vmlDrawing))/i.test(name) || !isOwned(found, name)) };
}

function isOwned(found: Map<string, SheetExtras>, name: string): boolean {
    const contains = (part: PackagePart | undefined, seen = new Set<PackagePart>()): boolean => {
        if (!part || seen.has(part)) {
            return false;
        }
        seen.add(part);
        return part.path === name || relationsPath(part.path) === name || part.relations.some(relation => contains(relation.part, seen));
    };
    return name.endsWith('/') || Array.from(found.values()).some(extra => contains(extra.drawing));
}

const SPARK_NAMESPACES = { x14: 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/main', xm: 'http://schemas.microsoft.com/office/excel/2006/main' };

/** The element is moved out of its sheet, so it must declare the prefixes the sheet's root declared. */
function withNamespaces(ext: string): string {
    return ext.replace(/^<ext\b[^>]*/, tag => Object.entries(SPARK_NAMESPACES)
        .reduce((result, [prefix, uri]) => result.includes(`xmlns:${prefix}=`) ? result : `${result} xmlns:${prefix}="${uri}"`, tag));
}

/** Writes a workbook and puts the drawings and sparklines of its sheets back. */
export async function saveWorkbook(book: Workbook): Promise<ArrayBuffer> {
    const plain = new Uint8Array(await book.xlsx.writeBuffer()).buffer;
    const pending = book.worksheets.filter(sheet => extras.get(sheet)?.drawing || extras.get(sheet)?.sparklines);
    if (!pending.length) {
        return plain;
    }
    const zip = await JSZip.loadAsync(plain);
    const paths = await sheetPaths(zip);
    const overrides: string[] = [];
    /** A copied sheet shares no part with its source: every part is written once per drawing. */
    const write = (part: PackagePart, written: Map<PackagePart, string>): string => {
        const known = written.get(part);
        if (known) {
            return known;
        }
        let path = part.path;
        for (let index = 1; zip.file(path); index++) {
            path = part.path.replace(/(?:_q\d+)?(\.[^./]+)$/, `_q${index}$1`);
        }
        written.set(part, path);
        zip.file(path, part.data);
        overrides.push(`<Override PartName="/${escapeXml(path)}" ContentType="${escapeXml(part.contentType)}"/>`);
        if (part.relations.length) {
            zip.file(relationsPath(path), EMPTY_RELS.replace('</Relationships>', part.relations.map(relation => `<Relationship Id="${escapeXml(relation.id)}" Type="${escapeXml(relation.type)}" ${relation.part
                ? `Target="/${escapeXml(write(relation.part, written))}"` : `Target="${escapeXml(relation.target ?? '')}" TargetMode="External"`}/>`).join('') + '</Relationships>'));
        }
        return path;
    };
    for (const sheet of pending) {
        const path = paths.get(sheet.name);
        let xml = path && await text(zip, path);
        if (!path || !xml) {
            throw new Error('Could not write the sheet drawings.');
        }
        const { drawing, sparklines } = extras.get(sheet)!;
        if (drawing) {
            const target = write(drawing, new Map());
            const relations = await text(zip, relationsPath(path)) ?? EMPTY_RELS;
            zip.file(relationsPath(path), relations.replace(/<\/Relationships>\s*$|<Relationships([^>]*)\/>\s*$/, (_end, attributes) =>
                `${attributes === undefined ? '' : `<Relationships${attributes}>`}<Relationship Id="rIdQaapDrawing" Type="${REL}/drawing" Target="/${escapeXml(target)}"/></Relationships>`));
            xml = insertBefore(xml, /<(?:legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b|<\/worksheet>/,
                `<drawing xmlns:r="${REL}" r:id="rIdQaapDrawing"/>`);
        }
        if (sparklines) {
            xml = xml.includes('</extLst>') ? insertBefore(xml, /<\/extLst>/, sparklines) : insertBefore(xml, /<\/worksheet>/, `<extLst>${sparklines}</extLst>`);
        }
        zip.file(path, xml);
    }
    const types = (await text(zip, '[Content_Types].xml'))!;
    zip.file('[Content_Types].xml', insertBefore(types, /<\/Types>/, overrides.join('')));
    return zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
}

function insertBefore(xml: string, marker: RegExp, content: string): string {
    const index = xml.search(marker);
    return index < 0 ? xml : xml.slice(0, index) + content + xml.slice(index);
}
