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

import * as assert from 'assert';
import * as vm from 'vm';
import { asciiOnlyJavaScript } from './ascii-only';

/** Runs a script that assigns `out`, in a fresh context, and returns what it assigned. */
function run(code: string): unknown {
    const sandbox: { out?: unknown } = {};
    vm.runInNewContext(code, sandbox);
    return JSON.parse(JSON.stringify(sandbox.out));
}

/** The rewritten code must be pure ASCII and must compute exactly the same value as the original. */
function assertSameBehaviour(source: string): void {
    const rewritten = asciiOnlyJavaScript(source, 'test.js');
    assert.ok(!/[^\x00-\x7f]/.test(rewritten), `non-ASCII left in: ${rewritten}`);
    assert.deepStrictEqual(run(rewritten), run(source), `behaviour changed for: ${source}`);
}

describe('asciiOnlyJavaScript', () => {

    it('escapes non-ASCII in a regular expression and keeps the matching behaviour', () => {
        // `.source` is not compared: the ASCII spelling of the same pattern has a different source text by design.
        assertSameBehaviour('out = [/dónde [ü]+/i.test("DÓNDE üü"), /é/.test("é"), /^ö$/.test("ö")];');
    });

    it('turns an identity escape of a non-ASCII character into a valid escape', () => {
        const rewritten = asciiOnlyJavaScript('out = /\\é/.test("é");');
        assert.ok(!/[^\x00-\x7f]/.test(rewritten));
        assert.strictEqual(run(rewritten), true);
    });

    it('escapes astral characters in a unicode regular expression as code point escapes', () => {
        const rewritten = asciiOnlyJavaScript('out = [/😀+/u.test("😀😀"), /[😀]/u.test("😀")];');
        assert.ok(rewritten.includes('\\u{1f600}'), rewritten);
        assert.deepStrictEqual(run(rewritten), [true, true]);
    });

    it('escapes non-ASCII in an untagged template and keeps the cooked value', () => {
        assertSameBehaviour('const n = 2; out = `Ñandú ${n} → 😀 ö`;');
    });

    it('rewrites a tagged template so the tag sees the same cooked and raw strings', () => {
        assertSameBehaviour('const tag = (s, ...v) => [s.raw, s, v]; out = tag`dónde\\n${1} → ${"x"}`;');
    });

    it('keeps String.raw exact for a non-ASCII regular expression source', () => {
        assertSameBehaviour('const src = String.raw`\\b(explora|dónde|qué es)\\b`; out = [src, new RegExp(src).test("dónde")];');
    });

    it('keeps an invalid escape in a tagged template as an undefined cooked value', () => {
        assertSameBehaviour('const tag = (s) => [s[0] === undefined, s.raw[0]]; out = tag`\\unicode é`;');
    });

    it('handles a tagged template nested in an untagged template with a non-ASCII expression', () => {
        assertSameBehaviour('const t = (s, ...v) => s.raw.join("|") + v.join(""); out = `a ${t`é${"ü"}`} ö`;');
    });

    it('escapes non-ASCII identifiers and comments without changing the value', () => {
        assertSameBehaviour('/*! Autor: José © */\nconst idé = 3; out = idé * 2;');
    });

    it('leaves ASCII code untouched', () => {
        const source = 'const x = "plain"; out = [x, /a+/g.source, `t${x}`];';
        assert.strictEqual(asciiOnlyJavaScript(source), source);
    });
});
