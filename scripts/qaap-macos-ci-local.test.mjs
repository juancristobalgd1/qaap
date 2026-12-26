// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, resolveNvmNodeBinary, resolvePackageDirs, scopeNameToPackageDir } from './qaap-macos-ci-local.mjs';

test('resolveNvmNodeBinary picks highest installed patch version for a Node major', () => {
    const fakeNvm = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-nvm-test-'));
    try {
        for (const ver of ['v22.13.0', 'v22.22.2', 'v24.22.3']) {
            const binDir = path.join(fakeNvm, ver, 'bin');
            fs.mkdirSync(binDir, { recursive: true });
            fs.writeFileSync(path.join(binDir, 'node'), '');
        }
        const n22 = resolveNvmNodeBinary(22, fakeNvm);
        assert.equal(n22.version, 'v22.22.2');
        const n24 = resolveNvmNodeBinary(24, fakeNvm);
        assert.equal(n24.version, 'v24.22.3');
        assert.equal(resolveNvmNodeBinary(99, fakeNvm), undefined);
    } finally {
        fs.rmSync(fakeNvm, { recursive: true, force: true });
    }
});

test('resolveNvmNodeBinary looks in NVM_DIR', () => {
    const nvmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-nvm-dir-'));
    const previous = process.env.NVM_DIR;
    try {
        const binDir = path.join(nvmDir, 'versions', 'node', 'v99.1.0', 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        fs.writeFileSync(path.join(binDir, 'node'), '');
        process.env.NVM_DIR = nvmDir;
        assert.equal(resolveNvmNodeBinary(99).bin, path.join(binDir, 'node'));
    } finally {
        if (previous === undefined) {
            delete process.env.NVM_DIR;
        } else {
            process.env.NVM_DIR = previous;
        }
        fs.rmSync(nvmDir, { recursive: true, force: true });
    }
});

test('scopeNameToPackageDir maps --scope=@theia/pkg and short names to packages/<pkg>', () => {
    const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-macos-repo-'));
    try {
        fs.mkdirSync(path.join(fakeRepo, 'packages', 'qaap-work-hub'), { recursive: true });
        fs.writeFileSync(path.join(fakeRepo, 'packages', 'qaap-work-hub', 'package.json'), '{"name":"@theia/qaap-work-hub"}');
        fs.mkdirSync(path.join(fakeRepo, 'dev-packages', 'private-re-exports'), { recursive: true });
        fs.writeFileSync(path.join(fakeRepo, 'dev-packages', 'private-re-exports', 'package.json'), '{"name":"@theia/re-exports"}');
        assert.equal(scopeNameToPackageDir('--scope=@theia/qaap-work-hub', fakeRepo), 'packages/qaap-work-hub');
        assert.equal(scopeNameToPackageDir('qaap-work-hub', fakeRepo), 'packages/qaap-work-hub');
        assert.equal(scopeNameToPackageDir('--scope=@theia/re-exports', fakeRepo), 'dev-packages/private-re-exports');
        assert.throws(() => resolvePackageDirs(['@theia/nonexistent'], fakeRepo), /Unknown workspace package/);
        assert.equal(scopeNameToPackageDir('--scope=@theia/nonexistent', fakeRepo), undefined);
    } finally {
        fs.rmSync(fakeRepo, { recursive: true, force: true });
    }
});

test('parseArgs validates workers and node majors', () => {
    const opts = parseArgs(['--nodes', '22,24', '--workers', '3', '--packages', 'qaap-work-hub,qaap-composer', '--dry-run']);
    assert.deepEqual(opts.nodes, [22, 24]);
    assert.equal(opts.workers, 3);
    assert.deepEqual(opts.packages, ['qaap-work-hub', 'qaap-composer']);
    assert.equal(opts.dryRun, true);
    assert.throws(() => parseArgs(['--workers', '0']), /Invalid --workers/);
});
