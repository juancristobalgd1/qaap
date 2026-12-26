// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildShards, discoverSpecEntries, readPackageMochaRequires } from './qaap-parallel-mocha.mjs';

test('discoverSpecEntries finds compiled spec files and ignores non-spec files', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-pm-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'small.spec.js'), 'x'.repeat(10));
    fs.writeFileSync(path.join(tmp, 'sub', 'large.spec.js'), 'x'.repeat(500));
    fs.writeFileSync(path.join(tmp, 'sub', 'medium.ui-spec.js'), 'x'.repeat(100));
    fs.writeFileSync(path.join(tmp, 'helper.js'), 'x'.repeat(1000));

    const found = discoverSpecEntries(tmp).map(e => ({ rel: path.relative(tmp, e.file), size: e.size }));
    assert.deepEqual(found, [
        { rel: 'small.spec.js', size: 10 },
        { rel: path.join('sub', 'large.spec.js'), size: 500 },
        { rel: path.join('sub', 'medium.ui-spec.js'), size: 100 },
    ]);
});

test('buildShards balances byte weight across shards and sorts each shard alphabetically', () => {
    const entries = [
        { file: 'z.spec.js', size: 1000 },
        { file: 'a.spec.js', size: 900 },
        { file: 'm.spec.js', size: 200 },
        { file: 'b.spec.js', size: 100 },
    ];
    const shards = buildShards(entries, 2);
    assert.equal(shards.length, 2);
    // z (1000) + b (100) = 1100; a (900) + m (200) = 1100; each sorted alphabetically
    assert.deepEqual(shards.map(s => [...s]).sort(), [
        ['a.spec.js', 'm.spec.js'],
        ['b.spec.js', 'z.spec.js'],
    ]);
});

test('readPackageMochaRequires reads array and string forms from package.json', t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-pm-req-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
        name: 'demo',
        mocha: { require: ['a', './b'] },
    }));
    assert.deepEqual(readPackageMochaRequires(tmp), ['a', './b']);
});
