// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const esbuildConfigPath = path.join(repoRoot, 'examples', 'browser', 'esbuild.mjs');
const require = createRequire(import.meta.url);

test('esbuild.mjs shims token-usage-configuration-widget date-fns import to formatDistanceToNow subpath', () => {
    const source = fs.readFileSync(esbuildConfigPath, 'utf8');
    assert.match(
        source,
        /'token-usage-configuration-widget\|date-fns':\s*"module\.exports = \{ formatDistanceToNow: require\('date-fns\/formatDistanceToNow'\)\.formatDistanceToNow \};"/,
    );
});

test('date-fns/formatDistanceToNow subpath matches date-fns barrel output', () => {
    const { formatDistanceToNow: barrelFn } = require('date-fns');
    const { formatDistanceToNow: shimFn } = require('date-fns/formatDistanceToNow');
    const now = Date.now();
    const samples = [
        new Date(now - 5_000),
        new Date(now - 120_000),
        new Date(now - 3_600_000 * 3),
        new Date(now - 86_400_000 * 5),
        new Date(now + 120_000),
    ];
    for (const date of samples) {
        assert.equal(shimFn(date, { addSuffix: true }), barrelFn(date, { addSuffix: true }));
        assert.equal(shimFn(date), barrelFn(date));
    }
});

test('esbuild.mjs externalizes vscode-oniguruma onig.wasm to lib/frontend/onig.wasm', () => {
    const source = fs.readFileSync(esbuildConfigPath, 'utf8');
    assert.match(source, /const externalOnigWasmPlugin = \{/);
    assert.match(source, /vscode-oniguruma\[\\\\\/\]release\[\\\\\/\]onig\\\.wasm/);
    assert.match(source, /new URL\('\.\/onig\.wasm', import\.meta\.url\)\.href/);
    assert.match(source, /plugins:\s*\[[^\]]*externalOnigWasmPlugin/);
});
