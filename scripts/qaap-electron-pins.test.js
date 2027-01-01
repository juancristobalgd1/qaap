// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it, afterEach } = require('node:test');
const { findElectronPinProblems } = require('./qaap-electron-pins');

const repoRoot = path.resolve(__dirname, '..');
const modules = 'node-pty,native-keymap,find-git-repositories,drivelist,keytar,cpu-features';
const tempRoots = [];

/**
 * Writes the four files the guard reads. Every option has the value of the repository unless overridden.
 */
function makeRoot(options = {}) {
    const { builderVersion = '45.4.1', pinned = '45.4.1', lockWorkspace = '45.4.1', lockInstalled = '45.4.1',
        electronModules = modules, browserModules = modules, electronRebuild } = options;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-electron-pins-'));
    tempRoots.push(root);
    const write = (file, content) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
    };
    write('examples/electron/electron-builder.yml', `appId: dev.qaaq.desktop\nelectronVersion: ${builderVersion}\n`);
    write('examples/electron/package.json', JSON.stringify({
        scripts: { rebuild: electronRebuild ?? `node ../../scripts/qaap-electron-rebuild.mjs --cacheRoot ../.. --modules ${electronModules}` },
        devDependencies: { electron: pinned }
    }));
    write('examples/browser/package.json', JSON.stringify({
        scripts: { rebuild: `theia rebuild:browser --cacheRoot ../.. --modules ${browserModules}` }
    }));
    write('package-lock.json', JSON.stringify({
        packages: {
            'examples/electron': { devDependencies: { electron: lockWorkspace } },
            'node_modules/electron': { version: lockInstalled }
        }
    }));
    return root;
}

describe('qaap-electron-pins', () => {
    afterEach(() => {
        for (const root of tempRoots.splice(0)) {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('accepts the pins of this repository', () => {
        assert.deepEqual(findElectronPinProblems(repoRoot), []);
    });

    it('accepts consistent pins', () => {
        assert.deepEqual(findElectronPinProblems(makeRoot()), []);
    });

    it('rejects an installer config that still names 42.8.1 after the upgrade to Electron 45.4.1', () => {
        const problems = findElectronPinProblems(makeRoot({ builderVersion: '42.8.1' }));
        assert.equal(problems.length, 1);
        assert.match(problems[0], /electronVersion is 42\.8\.1, but examples\/electron\/package\.json pins 45\.4\.1/);
    });

    it('rejects a lockfile that does not match package.json', () => {
        const problems = findElectronPinProblems(makeRoot({ lockInstalled: '42.11.18' }));
        assert.ok(problems.some(p => /node_modules\/electron version is 42\.11\.18/.test(p)), problems.join('\n'));
    });

    it('rejects a range instead of an exact version', () => {
        const problems = findElectronPinProblems(makeRoot({ pinned: '^45.4.1', builderVersion: '^45.4.1', lockWorkspace: '^45.4.1' }));
        assert.ok(problems.some(p => /must be an exact version/.test(p)), problems.join('\n'));
    });

    it('rejects rebuild lists that differ, or that leave out cpu-features', () => {
        const differ = findElectronPinProblems(makeRoot({ browserModules: modules.replace(',cpu-features', '') }));
        assert.ok(differ.some(p => /--modules lists differ/.test(p)), differ.join('\n'));
        assert.ok(differ.some(p => /does not list cpu-features/.test(p)), differ.join('\n'));
    });

    it('rejects a rebuild script without --modules', () => {
        const problems = findElectronPinProblems(makeRoot({ electronRebuild: 'theia rebuild:electron --cacheRoot ../..' }));
        assert.ok(problems.some(p => /passes no --modules list/.test(p)), problems.join('\n'));
    });
});
