// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildMochaInvocation, hasCompiledSpecs } from './qaap-run-mocha.mjs';
import { selectAffectedQaapTestPackages } from './qaap-test-changed.mjs';

test('buildMochaInvocation skips nyc by default and enables it with QAAP_COVERAGE=1 or --coverage', () => {
    const def = buildMochaInvocation([], {}, '/repo');
    assert.equal(def.coverage, false);
    assert.equal(def.args[0], path.join('/repo', 'node_modules', 'mocha', 'bin', 'mocha.js'));
    assert.ok(def.args.includes(path.join('/repo', 'configs', 'mocharc.yml')));
    assert.ok(def.args.includes('./lib/**/*.*spec.js'));

    const envCov = buildMochaInvocation([], { QAAP_COVERAGE: '1' }, '/repo');
    assert.equal(envCov.coverage, true);
    assert.equal(envCov.args[0], path.join('/repo', 'node_modules', 'nyc', 'bin', 'nyc.js'));
    assert.equal(envCov.args[1], path.join('/repo', 'node_modules', 'mocha', 'bin', 'mocha.js'));

    const flagCov = buildMochaInvocation(['--coverage', '--grep', 'smoke'], {}, '/repo');
    assert.equal(flagCov.coverage, true);
    assert.ok(flagCov.args.includes('--grep'));
    assert.ok(flagCov.args.includes('smoke'));
    assert.ok(!flagCov.args.includes('--coverage'));

    const explicitFile = buildMochaInvocation(['./lib/foo.spec.js'], {}, '/repo');
    assert.equal(explicitFile.hasExplicitSpecArg, true);
    assert.ok(!explicitFile.args.includes('./lib/**/*.*spec.js'));
});

test('hasCompiledSpecs detects compiled spec files under lib/', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-mocha-specs-'));
    try {
        assert.equal(hasCompiledSpecs(dir), false);
        fs.mkdirSync(path.join(dir, 'lib', 'browser'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'lib', 'browser', 'index.js'), '');
        assert.equal(hasCompiledSpecs(dir), false);
        fs.writeFileSync(path.join(dir, 'lib', 'browser', 'foo.spec.js'), '');
        assert.equal(hasCompiledSpecs(dir), true);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('selectAffectedQaapTestPackages expands reverse references within qaap-* packages', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-test-changed-'));
    try {
        for (const [pkg, refs] of [
            ['packages/qaap-core-x', []],
            ['packages/qaap-ui-y', ['../qaap-core-x']],
            ['packages/qaap-other', []],
        ]) {
            fs.mkdirSync(path.join(dir, pkg), { recursive: true });
            fs.writeFileSync(path.join(dir, pkg, 'tsconfig.json'), JSON.stringify({ references: refs.map(r => ({ path: r })) }));
        }
        assert.deepEqual(
            selectAffectedQaapTestPackages(dir, ['packages/qaap-core-x/src/a.ts']),
            ['packages/qaap-core-x', 'packages/qaap-ui-y'],
        );
        assert.deepEqual(selectAffectedQaapTestPackages(dir, ['README.md']), []);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
