// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildManifest, computeCleanPackages, MANIFEST_FILENAME, restoreCacheTimestamps } from './qaap-ts-cache-sync.mjs';

function makeRepoFixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-tscache-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
    git(['init']);
    git(['config', 'user.email', 'test@qaap.local']);
    git(['config', 'user.name', 'Qaap test']);

    fs.mkdirSync(path.join(root, 'configs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-a', 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-a', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-b', 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-b', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-c', 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages', 'pkg-c', 'lib'), { recursive: true });

    fs.writeFileSync(path.join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
    fs.writeFileSync(path.join(root, 'lerna.json'), '{"version":"1.0.0"}\n');
    fs.writeFileSync(path.join(root, 'configs', 'base.tsconfig.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'scripts', 'compile-references.js'), '// ok\n');

    fs.writeFileSync(path.join(root, 'packages', 'pkg-a', 'tsconfig.json'), JSON.stringify({ compilerOptions: { composite: true } }));
    fs.writeFileSync(path.join(root, 'packages', 'pkg-a', 'src', 'index.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'packages', 'pkg-b', 'tsconfig.json'), JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: '../pkg-a' }],
    }));
    fs.writeFileSync(path.join(root, 'packages', 'pkg-b', 'src', 'index.ts'), 'export const b = 2;\n');
    fs.writeFileSync(path.join(root, 'packages', 'pkg-c', 'tsconfig.json'), JSON.stringify({ compilerOptions: { composite: true } }));
    fs.writeFileSync(path.join(root, 'packages', 'pkg-c', 'src', 'index.ts'), 'export const c = 3;\n');

    git(['add', '.']);
    git(['commit', '-m', 'base']);

    // Simulate compiled outputs (ignored/untracked in real repo)
    for (const pkg of ['pkg-a', 'pkg-b', 'pkg-c']) {
        fs.writeFileSync(path.join(root, 'packages', pkg, 'lib', 'index.js'), '');
        fs.writeFileSync(path.join(root, 'packages', pkg, 'tsconfig.tsbuildinfo'), '{}');
    }

    return { root, git };
}

test('computeCleanPackages marks unchanged packages clean and invalidates transitive dependents', t => {
    const { root, git } = makeRepoFixture(t);
    const manifest = buildManifest(root);
    const manifestPath = path.join(root, MANIFEST_FILENAME);
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    // Edit pkg-a only: pkg-a and dependent pkg-b must be dirty; unrelated pkg-c stays clean.
    fs.writeFileSync(path.join(root, 'packages', 'pkg-a', 'src', 'index.ts'), 'export const a = 2;\n');
    git(['add', 'packages/pkg-a/src/index.ts']);
    git(['commit', '-m', 'edit pkg-a']);

    const { clean, reason } = computeCleanPackages(root, manifest);
    assert.equal(reason, 'ok');
    assert.deepEqual([...clean], ['packages/pkg-c']);

    const nowSec = 1_800_000_000;
    const restored = restoreCacheTimestamps(root, nowSec);
    assert.equal(restored.cleanCount, 1);
    assert.ok(fs.statSync(path.join(root, 'packages', 'pkg-c', 'tsconfig.tsbuildinfo')).mtimeMs >= nowSec * 1000);
    assert.ok(fs.statSync(path.join(root, 'packages', 'pkg-a', 'tsconfig.tsbuildinfo')).mtimeMs < 10_000);
    assert.ok(fs.statSync(path.join(root, 'packages', 'pkg-b', 'tsconfig.tsbuildinfo')).mtimeMs < 10_000);
});

test('computeCleanPackages invalidates all packages when a global build input changes', t => {
    const { root, git } = makeRepoFixture(t);
    const manifest = buildManifest(root);

    fs.writeFileSync(path.join(root, 'configs', 'base.tsconfig.json'), '{"compilerOptions":{}}\n');
    git(['add', 'configs/base.tsconfig.json']);
    git(['commit', '-m', 'edit tsconfig base']);

    const { clean, reason } = computeCleanPackages(root, manifest);
    assert.equal(reason, 'global-changed:configs');
    assert.equal(clean.size, 0);
});
