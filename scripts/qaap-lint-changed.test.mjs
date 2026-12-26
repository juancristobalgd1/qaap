// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBoundedEnv, groupFilesByPackage, parseArgs } from './qaap-lint-changed.mjs';

test('groupFilesByPackage keeps only src/test TS files in packages with a lint script', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-lint-changed-test-'));
    try {
        fs.mkdirSync(path.join(root, 'packages', 'qaap-a'), { recursive: true });
        fs.writeFileSync(path.join(root, 'packages', 'qaap-a', 'package.json'), JSON.stringify({
            name: '@theia/qaap-a',
            scripts: { lint: 'theiaext lint' },
        }));
        fs.mkdirSync(path.join(root, 'packages', 'qaap-nolint'), { recursive: true });
        fs.writeFileSync(path.join(root, 'packages', 'qaap-nolint', 'package.json'), JSON.stringify({
            name: '@theia/qaap-nolint',
            scripts: {},
        }));

        const grouped = groupFilesByPackage(root, [
            'packages/qaap-a/src/browser/view.tsx',
            'packages/qaap-a/src/node/service.ts',
            'packages/qaap-a/lib/node/service.ts',
            'packages/qaap-nolint/src/index.ts',
            'scripts/qaap-foo.ts',
        ]);
        assert.deepEqual([...grouped.keys()], ['packages/qaap-a']);
        assert.deepEqual(grouped.get('packages/qaap-a'), ['src/browser/view.tsx', 'src/node/service.ts']);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('buildBoundedEnv sets --max-old-space-size only when absent', () => {
    assert.equal(buildBoundedEnv({}, 2048).NODE_OPTIONS, '--max-old-space-size=2048');
    assert.equal(buildBoundedEnv({ NODE_OPTIONS: '--max-old-space-size=4096' }, 2048).NODE_OPTIONS, '--max-old-space-size=4096');
});

test('parseArgs validates flags', () => {
    const opts = parseArgs(['--base', 'HEAD~1', '--concurrency', '2', '--max-heap-mb', '1536', '--fix', '--dry-run']);
    assert.equal(opts.base, 'HEAD~1');
    assert.equal(opts.concurrency, 2);
    assert.equal(opts.maxHeapMb, 1536);
    assert.equal(opts.fix, true);
    assert.equal(opts.dryRun, true);
    assert.throws(() => parseArgs(['--concurrency', '0']), /Invalid --concurrency/);
    assert.throws(() => parseArgs(['--max-heap-mb', '128']), /Invalid --max-heap-mb/);
});
