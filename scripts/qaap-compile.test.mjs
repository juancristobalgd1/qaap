// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    ensureBoundedNodeOptions,
    parseArgs,
    selectAffectedPackages,
    selectQaapPackages,
} from './qaap-compile.mjs';

test('selectQaapPackages selects qaap-* plus ai-terminal and ai-ide', () => {
    const all = [
        'packages/core',
        'packages/ai-terminal',
        'packages/ai-ide',
        'packages/qaap-shared-core',
        'packages/qaap-work-hub',
        'examples/browser',
    ];
    assert.deepEqual(selectQaapPackages(all), [
        'packages/ai-terminal',
        'packages/ai-ide',
        'packages/qaap-shared-core',
        'packages/qaap-work-hub',
    ]);
});

test('selectAffectedPackages expands transitive reverse tsconfig dependents', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-compile-test-'));
    try {
        for (const [pkg, refs] of [
            ['packages/a', []],
            ['packages/b', ['../a']],
            ['packages/c', ['../b']],
            ['packages/unrelated', []],
        ]) {
            fs.mkdirSync(path.join(root, pkg), { recursive: true });
            fs.writeFileSync(
                path.join(root, pkg, 'tsconfig.json'),
                JSON.stringify({ references: refs.map(r => ({ path: r })) }),
            );
        }
        const all = ['packages/a', 'packages/b', 'packages/c', 'packages/unrelated'];

        const fromA = selectAffectedPackages(root, all, ['packages/a/src/foo.ts']);
        assert.equal(fromA.reason, 'affected-packages');
        assert.deepEqual(fromA.packages, ['packages/a', 'packages/b', 'packages/c']);

        const fromUnrelated = selectAffectedPackages(root, all, ['packages/unrelated/src/bar.ts']);
        assert.deepEqual(fromUnrelated.packages, ['packages/unrelated']);

        const docsOnly = selectAffectedPackages(root, all, ['README.md', 'doc/notes.md']);
        assert.equal(docsOnly.reason, 'no-package-files-changed');
        assert.deepEqual(docsOnly.packages, []);

        const globalCfg = selectAffectedPackages(root, all, ['configs/base.tsconfig.json']);
        assert.equal(globalCfg.reason, 'global-config-changed');
        assert.deepEqual(globalCfg.packages, all);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('parseArgs handles --qaap, --changed, --dry-run, and lerna passthrough', () => {
    assert.equal(parseArgs([]).mode, 'all');
    assert.equal(parseArgs(['--qaap']).mode, 'qaap');
    const changed = parseArgs(['--changed', 'HEAD~2', '--dry-run']);
    assert.equal(changed.mode, 'changed');
    assert.equal(changed.baseRef, 'HEAD~2');
    assert.equal(changed.dryRun, true);
    const pass = parseArgs(['--scope', '@theia/core']);
    assert.deepEqual(pass.passthroughLernaArgs, ['--scope', '@theia/core']);
});

test('ensureBoundedNodeOptions adds default 4096 MB cap only when unset', () => {
    assert.equal(ensureBoundedNodeOptions({}), '--max-old-space-size=4096');
    assert.equal(ensureBoundedNodeOptions({ NODE_OPTIONS: '--max-old-space-size=8192' }), '--max-old-space-size=8192');
    assert.equal(ensureBoundedNodeOptions({ NODE_OPTIONS: '--max_old_space_size=2048' }), '--max_old_space_size=2048');
    assert.equal(ensureBoundedNodeOptions({ NODE_OPTIONS: '--enable-source-maps' }), '--enable-source-maps --max-old-space-size=4096');
});
