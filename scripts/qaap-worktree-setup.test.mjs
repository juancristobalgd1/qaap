// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    buildCowCopyCommand,
    computeSeedableTsPackages,
    findMatchingDonor,
    hashLikeTypeScript,
    parseArgs,
    seedInstallOutputs,
    sha256File,
} from './qaap-worktree-setup.mjs';

function git(cwd, args) {
    return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

function buildInfoFor(root, pkg) {
    return JSON.stringify({ fileNames: ['./src/index.ts'], fileInfos: [{ version: sha256File(path.join(root, pkg, 'src', 'index.ts')) }] });
}

function makeTempRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-setup-test-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@qaap.local']);
    git(dir, ['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"name":"test"}\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'lib/\n*.tsbuildinfo\nnode_modules/\n');
    fs.writeFileSync(path.join(dir, 'lerna.json'), '{"version":"1.0.0"}\n');
    fs.mkdirSync(path.join(dir, 'configs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'configs', 'base.tsconfig.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'compile-references.js'), '// ref\n');

    fs.mkdirSync(path.join(dir, 'packages', 'pkg-a', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'packages', 'pkg-a', 'tsconfig.json'), JSON.stringify({ compilerOptions: { composite: true } }));
    fs.writeFileSync(path.join(dir, 'packages', 'pkg-a', 'src', 'index.ts'), 'export const a = 1;\n');

    fs.mkdirSync(path.join(dir, 'packages', 'pkg-b', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'packages', 'pkg-b', 'tsconfig.json'), JSON.stringify({
        compilerOptions: { composite: true },
        references: [{ path: '../pkg-a' }],
    }));
    fs.writeFileSync(path.join(dir, 'packages', 'pkg-b', 'src', 'index.ts'), 'export const b = 2;\n');

    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);
    return dir;
}

test('buildCowCopyCommand selects native CoW flags per platform', () => {
    assert.deepEqual(buildCowCopyCommand('darwin', '/a', '/b'), { cmd: 'cp', args: ['-cR', '/a', '/b'] });
    assert.deepEqual(buildCowCopyCommand('linux', '/a', '/b'), { cmd: 'cp', args: ['--reflink=always', '-a', '/a', '/b'] });
    assert.equal(buildCowCopyCommand('win32', '/a', '/b'), undefined);
});

test('parseArgs parses options and rejects invalid min-free-mb', () => {
    const parsed = parseArgs(['--from', '/donor', '--skip-ts-seed', '--fallback-npm-ci', '--min-free-mb', '4096', '--dry-run']);
    assert.equal(parsed.from, '/donor');
    assert.equal(parsed.skipTsSeed, true);
    assert.equal(parsed.fallbackNpmCi, true);
    assert.equal(parsed.minFreeMb, 4096);
    assert.equal(parsed.dryRun, true);
    assert.throws(() => parseArgs(['--min-free-mb', '100']), /Invalid --min-free-mb/);
    assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
});

test('findMatchingDonor matches real node_modules with identical lockfile and skips symlinks', () => {
    const base = makeTempRepo();
    const wt = `${base}-wt`;
    try {
        fs.mkdirSync(path.join(base, 'node_modules', 'dummy'), { recursive: true });
        git(base, ['worktree', 'add', '--detach', wt, 'HEAD']);

        const match = findMatchingDonor(wt);
        assert.equal(match.reason, 'lockfile-match');
        assert.equal(fs.realpathSync(match.donor), fs.realpathSync(base));
        assert.equal(match.lockHash, sha256File(path.join(base, 'package-lock.json')));

        // Different dependency patches reject the donor, although the lockfiles match.
        const patches = path.join(wt, 'dev-packages', 'cli', 'patches');
        fs.mkdirSync(patches, { recursive: true });
        fs.writeFileSync(path.join(patches, 'dep+1.0.0.patch'), 'patch');
        assert.equal(findMatchingDonor(wt, base).donor, undefined);
        fs.rmSync(patches, { recursive: true });

        // Lockfile mismatch rejects donor.
        fs.writeFileSync(path.join(wt, 'package-lock.json'), '{"lockfileVersion":3,"name":"changed"}\n');
        const mismatch = findMatchingDonor(wt, base);
        assert.equal(mismatch.donor, undefined);
        assert.equal(mismatch.reason, 'no-matching-lockfile-donor');
    } finally {
        git(base, ['worktree', 'remove', '--force', wt]);
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('computeSeedableTsPackages seeds unchanged packages and propagates transitive dirtiness', () => {
    const base = makeTempRepo();
    const wt = `${base}-wt`;
    try {
        // Populate compiled artifacts in donor.
        for (const pkg of ['packages/pkg-a', 'packages/pkg-b']) {
            fs.mkdirSync(path.join(base, pkg, 'lib'), { recursive: true });
            fs.writeFileSync(path.join(base, pkg, 'lib', 'index.js'), 'exports.x = 1;\n');
            fs.writeFileSync(path.join(base, pkg, 'tsconfig.tsbuildinfo'), buildInfoFor(base, pkg));
        }
        git(base, ['worktree', 'add', '-b', 'feat-change', wt, 'HEAD']);

        // Identical commits: both packages are seedable.
        const both = computeSeedableTsPackages(base, wt);
        assert.equal(both.reason, 'ok');
        assert.deepEqual(both.seedable, ['packages/pkg-a', 'packages/pkg-b']);

        // Uncommitted edits and new files in the target are not seedable either.
        const targetSource = path.join(wt, 'packages', 'pkg-a', 'src', 'index.ts');
        fs.writeFileSync(targetSource, 'export const a = 2;\n');
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, []);
        git(wt, ['checkout', '--', '.']);
        const added = path.join(wt, 'packages', 'pkg-b', 'src', 'added.ts');
        fs.writeFileSync(added, 'export const c = 3;\n');
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a']);
        fs.rmSync(added);
        fs.writeFileSync(path.join(wt, 'configs', 'base.tsconfig.json'), '{ }\n');
        assert.equal(computeSeedableTsPackages(base, wt).reason, 'global-dirty:configs/base.tsconfig.json');
        git(wt, ['checkout', '--', '.']);

        // A donor whose lib/ was built from other sources is not seedable.
        const donorInfo = path.join(base, 'packages', 'pkg-b', 'tsconfig.tsbuildinfo');
        fs.writeFileSync(donorInfo, JSON.stringify({ fileNames: ['./src/index.ts'], fileInfos: ['0'.repeat(64)] }));
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a']);
        fs.writeFileSync(donorInfo, buildInfoFor(base, 'packages/pkg-b'));

        // A dependency rebuilt after its dependent leaves the dependent's output old.
        const dependencyTypes = path.join(base, 'packages', 'pkg-a', 'lib', 'index.d.ts');
        fs.writeFileSync(dependencyTypes, 'export declare const a = 1;\n');
        const withDependency = JSON.parse(buildInfoFor(base, 'packages/pkg-b'));
        withDependency.fileNames.push('../pkg-a/lib/index.d.ts');
        withDependency.fileInfos.push(sha256File(dependencyTypes));
        fs.writeFileSync(donorInfo, JSON.stringify(withDependency));
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a', 'packages/pkg-b']);
        fs.writeFileSync(dependencyTypes, 'export declare const a = 2;\n');
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a']);
        fs.writeFileSync(donorInfo, buildInfoFor(base, 'packages/pkg-b'));

        // A source committed after the donor build was never compiled.
        for (const root of [base, wt]) {
            fs.writeFileSync(path.join(root, 'packages', 'pkg-b', 'src', 'late.ts'), 'export const late = 1;\n');
            git(root, ['add', '.']);
            git(root, ['commit', '-m', 'late source']);
        }
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a']);
        for (const root of [base, wt]) {
            git(root, ['reset', '--hard', 'HEAD~1']);
        }

        // Compiler options newer than the donor build invalidate it.
        const baseConfig = path.join(base, 'configs', 'base.tsconfig.json');
        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(baseConfig, later, later);
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, []);
        fs.utimesSync(baseConfig, new Date(0), new Date(0));
        fs.utimesSync(path.join(base, 'packages', 'pkg-b', 'tsconfig.json'), later, later);
        assert.deepEqual(computeSeedableTsPackages(base, wt).seedable, ['packages/pkg-a']);
        fs.utimesSync(path.join(base, 'packages', 'pkg-b', 'tsconfig.json'), new Date(0), new Date(0));

        // Changing pkg-a in wt invalidates both pkg-a and dependent pkg-b.
        fs.writeFileSync(path.join(wt, 'packages', 'pkg-a', 'src', 'index.ts'), 'export const a = 99;\n');
        git(wt, ['add', 'packages/pkg-a/src/index.ts']);
        git(wt, ['commit', '-m', 'touch a']);
        const none = computeSeedableTsPackages(base, wt);
        assert.equal(none.reason, 'ok');
        assert.deepEqual(none.seedable, []);

        // Changing only pkg-b keeps pkg-a seedable.
        git(wt, ['reset', '--hard', 'HEAD~1']);
        fs.writeFileSync(path.join(wt, 'packages', 'pkg-b', 'src', 'index.ts'), 'export const b = 99;\n');
        git(wt, ['add', 'packages/pkg-b/src/index.ts']);
        git(wt, ['commit', '-m', 'touch b']);
        const onlyA = computeSeedableTsPackages(base, wt);
        assert.equal(onlyA.reason, 'ok');
        assert.deepEqual(onlyA.seedable, ['packages/pkg-a']);
    } finally {
        git(base, ['worktree', 'remove', '--force', wt]);
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('hashLikeTypeScript ignores the byte order mark and the final source map comment, like tsc', () => {
    const plain = hashLikeTypeScript('export {};\n');
    assert.equal(hashLikeTypeScript('\uFEFFexport {};\n//# source' + 'MappingURL=index.d.ts.map'), plain);
    assert.notEqual(hashLikeTypeScript('export {};'), plain);
});

test('seedInstallOutputs adds the generated re-exports without replacing tracked files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-setup-outputs-'));
    try {
        const write = (rel, content) => {
            fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
            fs.writeFileSync(path.join(root, rel), content);
        };
        write('donor/packages/core/shared/ajv/index.js', 'donor');
        write('donor/packages/core/shared/@theia/request/lib/proxy/index.js', 'generated');
        write('donor/packages/core/lib/browser/catalog.json', '{}');
        write('target/packages/core/shared/ajv/index.js', 'target');
        seedInstallOutputs(path.join(root, 'donor'), path.join(root, 'target'));
        const read = rel => fs.readFileSync(path.join(root, 'target/packages/core/shared', rel), 'utf8');
        assert.equal(read('ajv/index.js'), 'target');
        assert.equal(read('@theia/request/lib/proxy/index.js'), 'generated');
        assert.equal(read('../lib/browser/catalog.json'), '{}');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
