// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectAffectedQaapTestPackages } from './qaap-test-changed.mjs';
import { compilePackages } from './qaap-ts-cache-sync.mjs';
import { collectChangedTsFiles, unsafeFixOverrides } from './qaap-lint-changed.mjs';
import {
    collectChangedFiles,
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

test('an unresolvable base ref fails instead of reporting no changes', () => {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    assert.throws(() => collectChangedFiles(repo, 'no-such-ref'), /Cannot compare HEAD with "no-such-ref"/);
    assert.throws(() => collectChangedTsFiles(repo, 'no-such-ref'), /Cannot compare HEAD with "no-such-ref"/);
});

test('--fix turns the unsafe backlog rules off for qaap packages only', () => {
    assert.ok(unsafeFixOverrides('packages/qaap-composer').includes('@theia/shared-dependencies: off'));
    assert.deepEqual(unsafeFixOverrides('packages/core'), []);
});

test('selectAffectedQaapTestPackages follows dependents of upstream packages', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-test-changed-'));
    try {
        for (const [pkg, refs] of [['core', []], ['editor', ['../core']], ['qaap-a', ['../editor']], ['qaap-b', []]]) {
            fs.mkdirSync(path.join(root, 'packages', pkg), { recursive: true });
            fs.writeFileSync(path.join(root, 'packages', pkg, 'tsconfig.json'), JSON.stringify({ references: refs.map(r => ({ path: r })) }));
        }
        assert.deepEqual(selectAffectedQaapTestPackages(root, ['packages/core/src/common/uri.ts']), ['packages/qaap-a']);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('compilePackages runs precompile, then cleans dangling output, then runs tsc; examples are not cleaned', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-compile-steps-'));
    try {
        const log = path.join(root, 'log.txt');
        const write = (rel, content) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        const tool = name => `require('fs').appendFileSync(${JSON.stringify(log)}, '${name} ' + process.argv.slice(2).join(' ') + '\\n');`;
        write('dev-packages/private-ext-scripts/bin/theia-ts-clean.js', tool('clean'));
        write('node_modules/typescript/bin/tsc', tool('tsc'));
        write('packages/a/gen.js', tool('gen'));
        write('packages/a/package.json', JSON.stringify({ scripts: { precompile: 'node gen.js', compile: 'theiaext compile' } }));
        write('examples/browser/package.json', JSON.stringify({ scripts: { compile: 'tsc -b' } }));
        compilePackages(root, ['examples/browser', 'packages/a']);
        assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.trim()), [
            'gen', 'clean packages/a', 'tsc -b examples/browser packages/a',
        ]);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
