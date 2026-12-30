// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as acorn from 'acorn';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Makes a built JavaScript file pure ASCII without changing what it means.
 *
 * esbuild escapes non-ASCII in strings and identifiers only. The backend bundle still carries non-ASCII in regular
 * expression literals, template literals (untagged and tagged, e.g. `String.raw`) and license comments. V8 stores a
 * script that contains any non-ASCII character as two-byte text, which costs memory on every backend boot.
 *
 * Every rewrite is parsed, not searched for: the AST gives the exact source range of each literal, so an escape is only
 * written where the source text is actually that literal.
 *
 * - Regular expression literal: each non-ASCII code point of the pattern becomes `\uXXXX` (or `\u{...}` with the `u`/`v`
 *   flag). A backslash before a non-ASCII character (identity escape) is dropped, so `\é` becomes `\u00e9`.
 * - Untagged template: each non-ASCII code point of the raw text becomes an escape. The cooked value is unchanged.
 * - Tagged template (e.g. `String.raw`): the tag sees the raw text, which an escape would change. The node is rewritten
 *   to an equivalent array literal with the same cooked and raw strings, `tag(Object.freeze(Object.defineProperty([...],
 *   'raw', {value: Object.freeze([...])})), ...expressions)`. Each string is written as an ASCII JavaScript literal with
 *   the same value.
 * - Identifier and comment: each non-ASCII code point becomes `\uXXXX` in the source. Identifier escapes are valid and
 *   comment text is not executed.
 *
 * Nodes that contain another rewrite are left for a later pass, so nested templates and expressions are rewritten
 * innermost first. The function throws if non-ASCII text remains: a build must fail rather than ship it.
 *
 * @internal Used by the backend production build (`examples/browser/esbuild.mjs`) and its tests.
 */
export function asciiOnlyJavaScript(source: string, fileName: string = '<bundle>'): string {
    let code = source;
    const maxPasses = 64;
    for (let pass = 0; ; pass++) {
        const edits = collectEdits(code);
        if (edits.length === 0) {
            break;
        }
        if (pass === maxPasses) {
            throw new Error(`${fileName}: the ASCII pass did not converge after ${maxPasses} passes (${edits.length} edits pending)`);
        }
        code = applyEdits(code, edits);
    }
    const remaining = findNonAscii(code);
    if (remaining.length > 0) {
        const sample = remaining.slice(0, 5).map(index => {
            const line = code.slice(0, index).split('\n').length;
            return `line ${line}: ${JSON.stringify(code.slice(index, index + 20))}`;
        });
        throw new Error(`${fileName} still contains ${remaining.length} non-ASCII character(s) after the ASCII pass: ${sample.join('; ')}`);
    }
    return code;
}

/** Rewrites every `.js` file directly or indirectly under `directory` in place; returns the files changed. */
export function asciiOnlyJavaScriptFiles(directory: string): string[] {
    const changed: string[] = [];
    for (const file of listJavaScriptFiles(directory)) {
        const source = fs.readFileSync(file, 'utf8');
        const result = asciiOnlyJavaScript(source, path.relative(process.cwd(), file));
        if (result !== source) {
            fs.writeFileSync(file, result);
            changed.push(file);
        }
    }
    return changed;
}

interface Edit {
    readonly start: number;
    readonly end: number;
    readonly text: string;
    /** Tagged templates are rewritten as a whole, so they may only be applied when nothing inside them is pending. */
    readonly wholeNode: boolean;
}

function collectEdits(code: string): Edit[] {
    const edits: Edit[] = [];
    const comments: acorn.Comment[] = [];
    const ast = acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowHashBang: true,
        allowReturnOutsideFunction: true,
        onComment: comments,
    });
    for (const comment of comments) {
        if (hasNonAscii(comment.value)) {
            edits.push({ start: comment.start, end: comment.end, text: escapeNonAscii(code.slice(comment.start, comment.end), false), wholeNode: false });
        }
    }
    walk(ast, undefined, (rawNode, rawParent) => {
        const node = rawNode as NodeView;
        const parent = rawParent as NodeView | undefined;
        const source = (start: number, end: number): string => code.slice(start, end);
        // Checked on the source text: acorn decodes `\u00c0` in `node.name`, so the name is non-ASCII even after escaping.
        if (node.type === 'Identifier' && hasNonAscii(source(node.start, node.end))) {
            // `\u{...}` is the only valid escape for an astral identifier character.
            edits.push({ start: node.start, end: node.end, text: escapeNonAscii(source(node.start, node.end), true), wholeNode: false });
        } else if (node.type === 'Literal' && node.regex && hasNonAscii(source(node.start, node.end))) {
            edits.push({ start: node.start, end: node.end, text: regExpLiteral(source(node.start, node.end)), wholeNode: false });
        } else if (node.type === 'Literal' && typeof node.value === 'string' && hasNonAscii(source(node.start, node.end))) {
            edits.push({ start: node.start, end: node.end, text: escapeSourceText(source(node.start, node.end), false), wholeNode: false });
        } else if (node.type === 'TemplateLiteral') {
            // A tagged template is handled on its TaggedTemplateExpression, which holds the tag and the expressions.
            if (parent?.type === 'TaggedTemplateExpression' && parent.quasi === (node as unknown)) {
                return;
            }
            for (const quasi of node.quasis ?? []) {
                const raw = source(quasi.start, quasi.end);
                if (hasNonAscii(raw)) {
                    edits.push({ start: quasi.start, end: quasi.end, text: escapeNonAscii(raw, false), wholeNode: false });
                }
            }
        } else if (node.type === 'TaggedTemplateExpression' && node.quasi && hasNonAscii(source(node.quasi.start, node.quasi.end))) {
            edits.push({ start: node.start, end: node.end, text: taggedTemplate(code, node as unknown as TaggedTemplateNode), wholeNode: true });
        }
    });
    return selectNonNested(edits);
}

/**
 * Keeps the edits that contain no other edit; the rest are re-collected in the next pass on the rewritten code.
 * Edits are source ranges that either nest or are disjoint. Sorted by start ascending and end descending, an edit
 * contains another one exactly when some later edit ends at or before its end.
 */
function selectNonNested(edits: Edit[]): Edit[] {
    const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: Edit[] = [];
    let minLaterEnd = Number.POSITIVE_INFINITY;
    for (let i = sorted.length - 1; i >= 0; i--) {
        const edit = sorted[i];
        if (minLaterEnd > edit.end) {
            kept.push(edit);
        }
        minLaterEnd = Math.min(minLaterEnd, edit.end);
    }
    return kept;
}

/** Applies non-overlapping edits in one pass over the source. */
function applyEdits(code: string, edits: Edit[]): string {
    const sorted = [...edits].sort((a, b) => a.start - b.start);
    const parts: string[] = [];
    let cursor = 0;
    for (const edit of sorted) {
        parts.push(code.slice(cursor, edit.start), edit.text);
        cursor = edit.end;
    }
    parts.push(code.slice(cursor));
    return parts.join('');
}

/** The fields of the AST nodes this pass reads; acorn's base `Node` type does not declare them. */
interface NodeView extends acorn.Node {
    name?: string;
    value?: unknown;
    regex?: unknown;
    quasi?: TemplateNode;
    quasis?: TemplateNode['quasis'];
}

interface TaggedTemplateNode extends acorn.Node {
    tag: acorn.Node;
    quasi: TemplateNode;
}

function taggedTemplate(code: string, node: TaggedTemplateNode): string {
    const cooked = node.quasi.quasis.map(quasi => asciiStringLiteral(quasi.value.cooked ?? undefined));
    const raw = node.quasi.quasis.map(quasi => asciiStringLiteral(quasi.value.raw));
    const strings = `Object.freeze(Object.defineProperty([${cooked.map(c => c === 'undefined' ? 'void 0' : c).join(', ')}], "raw", { value: Object.freeze([${raw.join(', ')}]) }))`;
    const args = node.quasi.expressions.map(expression => ', ' + code.slice(expression.start, expression.end)).join('');
    return `(${code.slice(node.tag.start, node.tag.end)})(${strings}${args})`;
}

function regExpLiteral(literal: string): string {
    const lastSlash = literal.lastIndexOf('/');
    const flags = literal.slice(lastSlash + 1);
    const unicodeMode = flags.includes('u') || flags.includes('v');
    return '/' + escapeSourceText(literal.slice(1, lastSlash), unicodeMode) + '/' + flags;
}

/**
 * Escapes the non-ASCII characters of a regular expression pattern or a string literal body. A backslash before a
 * non-ASCII character is an identity escape (it means the character), so the backslash is dropped. A backslash before a
 * line or paragraph separator is a line continuation, which contributes no character, so both are dropped.
 */
function escapeSourceText(text: string, unicodeMode: boolean): string {
    const chars = Array.from(text);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
        const char = chars[i];
        if (char === '\\' && i + 1 < chars.length) {
            const next = chars[i + 1];
            if (next === '\u2028' || next === '\u2029') {
                out += '';
            } else if (codePointOf(next) > 0x7f) {
                out += escapeCodePoint(codePointOf(next), unicodeMode);
            } else {
                out += char + next;
            }
            i++;
        } else if (codePointOf(char) > 0x7f) {
            out += escapeCodePoint(codePointOf(char), unicodeMode);
        } else {
            out += char;
        }
    }
    return out;
}

/** An ASCII JavaScript string literal with exactly the given value (undefined becomes `undefined`). */
function asciiStringLiteral(value: string | undefined): string {
    if (value === undefined) {
        return 'undefined';
    }
    return JSON.stringify(value).replace(/[\u0080-\uffff]/g, char => escapeUnit(char.charCodeAt(0)));
}

/** Escapes each non-ASCII code point of `text` as it is written in source; ASCII text is kept. */
function escapeNonAscii(text: string, unicodeMode: boolean): string {
    let out = '';
    for (const char of text) {
        out += codePointOf(char) > 0x7f ? escapeCodePoint(codePointOf(char), unicodeMode) : char;
    }
    return out;
}

function escapeCodePoint(codePoint: number, unicodeMode: boolean): string {
    if (codePoint <= 0xffff) {
        return escapeUnit(codePoint);
    }
    if (unicodeMode) {
        return `\\u{${codePoint.toString(16)}}`;
    }
    const offset = codePoint - 0x10000;
    return escapeUnit(0xd800 + (offset >> 10)) + escapeUnit(0xdc00 + (offset & 0x3ff));
}

function escapeUnit(unit: number): string {
    return '\\u' + unit.toString(16).padStart(4, '0');
}

function codePointOf(char: string): number {
    return char.codePointAt(0) ?? 0;
}

function hasNonAscii(text: string): boolean {
    return /[^\x00-\x7f]/.test(text);
}

function findNonAscii(text: string): number[] {
    const found: number[] = [];
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) > 0x7f) {
            found.push(i);
        }
    }
    return found;
}

function listJavaScriptFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...listJavaScriptFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            files.push(full);
        }
    }
    return files.sort();
}

interface TemplateNode extends acorn.Node {
    quasis: Array<acorn.Node & { value: { raw: string; cooked: string | null } }>;
    expressions: acorn.Node[];
}

/** Visits every AST node with its parent. */
function walk(node: acorn.Node, parent: acorn.Node | undefined, visit: (node: acorn.Node, parent: acorn.Node | undefined) => void): void {
    if (!node || typeof (node as acorn.Node).type !== 'string') {
        return;
    }
    visit(node, parent);
    for (const key of Object.keys(node)) {
        const value = (node as unknown as Record<string, unknown>)[key];
        if (Array.isArray(value)) {
            for (const child of value) {
                if (child && typeof child.type === 'string') {
                    walk(child, node, visit);
                }
            }
        } else if (value && typeof (value as acorn.Node).type === 'string') {
            walk(value as acorn.Node, node, visit);
        }
    }
}
