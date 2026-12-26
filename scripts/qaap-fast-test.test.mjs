// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractImports, findAffectedSpecs, parseArgs, splitSpecs } from './qaap-fast-test.mjs';

const require = createRequire(import.meta.url);
const hook = require('./qaap-fast-test-hook.cjs');

function makeRepo(t, files) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-fast-test-spec-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
    }
    return root;
}

test('extractImports finds static, side-effect, dynamic and require imports', () => {
    assert.deepEqual(extractImports([
        "import { a } from './a';", "import type { B } from '../b';", "import './side-effect';",
        "export * from './c';", "require('./d');", "await import('./e');", "import {\n  f,\n} from '@theia/qaap-x/lib/f';",
    ].join('\n')), ['./a', '../b', './side-effect', './c', './d', './e', '@theia/qaap-x/lib/f']);
});

test('findAffectedSpecs follows imports transitively and across packages, and survives cycles', t => {
    const root = makeRepo(t, {
        'packages/qaap-a/src/leaf.ts': "import './mid';",
        'packages/qaap-a/src/mid.ts': "import { x } from './leaf';",
        'packages/qaap-a/src/mid.spec.ts': "import './mid';",
        'packages/qaap-a/src/other.spec.ts': "import './other';",
        'packages/qaap-b/src/view.tsx': "import { x } from '@theia/qaap-a/lib/mid';",
        'packages/qaap-b/src/view.ui-spec.ts': "import './view';",
    });
    const rel = specs => specs.map(spec => path.relative(root, spec).split(path.sep).join('/'));
    assert.deepEqual(rel(findAffectedSpecs(root, [path.join(root, 'packages/qaap-a/src/leaf.ts')])),
        ['packages/qaap-a/src/mid.spec.ts', 'packages/qaap-b/src/view.ui-spec.ts']);
    assert.deepEqual(rel(findAffectedSpecs(root, [path.join(root, 'packages/qaap-a/src/other.spec.ts')])), ['packages/qaap-a/src/other.spec.ts']);
    assert.deepEqual(findAffectedSpecs(root, [path.join(root, 'README.md')]), []);
});

test('the hook runs the edited source, resolves files not built yet, and never writes lib', t => {
    const root = makeRepo(t, {
        'packages/qaap-a/src/stale.ts': "export const value: string = 'edited';",
        'packages/qaap-a/lib/stale.js': "exports.value = 'old build';",
        'packages/qaap-a/src/fresh.ts': "export const value: string = 'source';",
        'packages/qaap-a/lib/fresh.js': "exports.value = 'built';",
        'packages/qaap-a/src/brand-new.ts': "import { value } from './stale';\nexport const seen: string = value;",
    });
    const pkg = path.join(root, 'packages', 'qaap-a');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(pkg, 'lib', 'stale.js'), old, old);
    fs.utimesSync(path.join(pkg, 'src', 'fresh.ts'), old, old);
    const { stats, uninstall } = hook.install();
    t.after(uninstall);
    assert.equal(require(path.join(pkg, 'lib', 'brand-new')).seen, 'edited');
    assert.equal(require(path.join(pkg, 'lib', 'fresh')).value, 'built');
    assert.equal(stats.transpiled, 2);
    assert.equal(fs.existsSync(path.join(pkg, 'lib', 'brand-new.js')), false);
    assert.equal(fs.readFileSync(path.join(pkg, 'lib', 'stale.js'), 'utf8'), "exports.value = 'old build';");
    assert.throws(() => require(path.join(pkg, 'lib', 'missing')), /Cannot find module/);
});

test('the hook reports syntax errors instead of running broken output', t => {
    const root = makeRepo(t, { 'packages/qaap-a/src/broken.ts': 'export const = ;' });
    const file = path.join(root, 'packages/qaap-a/src/broken.ts');
    assert.throws(() => hook.transpile(file), /broken\.ts/);
});

test('parseArgs separates paths from Mocha options and rejects unknown flags', () => {
    assert.deepEqual(parseArgs(['--base', 'main', 'a.ts', '-g', 'x']), { base: 'main', dryRun: false, paths: ['a.ts'], mochaArgs: ['-g', 'x'] });
    assert.throws(() => parseArgs(['--nope']), /Unknown option/);
    assert.throws(() => parseArgs(['--base']), /needs a value/);
});

test('the hook inlines const enum values recorded by the previous build', t => {
    const root = makeRepo(t, {
        'packages/qaap-a/src/use.ts': "import { E } from '@theia/x/lib/e';\nexport const v = E.A;\nexport const w = E.AB;",
        'packages/qaap-a/lib/use.js': 'exports.v = 7 /* E.A */;',
    });
    const pkg = path.join(root, 'packages', 'qaap-a');
    const output = hook.transpile(path.join(pkg, 'src', 'use.ts'), path.join(pkg, 'lib', 'use.js'));
    assert.match(output, /exports\.v = 7;/);
    assert.match(output, /exports\.w = e_1\.E\.AB;/);
});

test('splitSpecs keeps every spec once and bounds the job size', () => {
    const specs = Array.from({ length: 95 }, (_, i) => `s${i}`);
    const jobs = splitSpecs(specs);
    assert.deepEqual(jobs.map(job => job.length), [32, 32, 31]);
    assert.deepEqual(jobs.flat().sort(), [...specs].sort());
    assert.deepEqual(splitSpecs([]), []);
});

test('the hook trusts the build hashes over file dates', t => {
    const source = 'export const value = 1;';
    const root = makeRepo(t, {
        'packages/qaap-a/src/same.ts': source,
        'packages/qaap-a/lib/same.js': '',
        'packages/qaap-a/src/edited.ts': source,
        'packages/qaap-a/lib/edited.js': '',
        'packages/qaap-a/tsconfig.tsbuildinfo': JSON.stringify({
            fileNames: ['./src/same.ts', './src/edited.ts'],
            fileInfos: [{ version: createHash('sha256').update(source).digest('hex') }, 'another-hash'],
        }),
    });
    const pkg = path.join(root, 'packages', 'qaap-a');
    const old = new Date(Date.now() - 60_000);
    // A checkout makes an unchanged source newer than its build; a copied lib is newer than an edited source.
    fs.utimesSync(path.join(pkg, 'lib', 'same.js'), old, old);
    fs.utimesSync(path.join(pkg, 'src', 'edited.ts'), old, old);
    assert.equal(hook.isStale(path.join(pkg, 'lib', 'same.js'), path.join(pkg, 'src', 'same.ts')), false);
    assert.equal(hook.isStale(path.join(pkg, 'lib', 'edited.js'), path.join(pkg, 'src', 'edited.ts')), true);
});
