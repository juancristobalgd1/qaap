#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
/**
 * CI guard: the Electron version of the desktop installers must be the one the app is built and rebuilt for.
 *
 * Checks, for the repository at `root` (default: this checkout):
 * - `electronVersion` in examples/electron/electron-builder.yml, the `electron` devDependency of
 *   examples/electron/package.json, and the lockfile entries of examples/electron and node_modules/electron all name the
 *   same exact version (after the upgrade to Electron 45.4.1 the installer config still named 42.8.1; the release of
 *   0.1.116 was stopped before publishing);
 * - the `rebuild` scripts of examples/electron and examples/browser pass the same `--modules` list, and it includes
 *   cpu-features (a native module the installers need).
 *
 * Usage:
 *   node scripts/qaap-electron-pins.js [root]
 * Exit code: 0 when consistent, 1 with the problems printed otherwise.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const MODULES_OPTION = /--modules\s+(\S+)/;
const REQUIRED_MODULE = 'cpu-features';

function readJson(root, file) {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
}

function readText(root, file) {
    return fs.readFileSync(path.join(root, file), 'utf8');
}

/**
 * @param {string} root repository root
 * @returns {string[]} the problems found, empty when the pins are consistent
 */
function findElectronPinProblems(root) {
    const problems = [];
    const pins = {};

    const builderMatch = /^electronVersion:\s*(\S+)\s*$/m.exec(readText(root, 'examples/electron/electron-builder.yml'));
    pins['examples/electron/electron-builder.yml electronVersion'] = builderMatch ? builderMatch[1] : undefined;

    const electronPackage = readJson(root, 'examples/electron/package.json');
    pins['examples/electron/package.json devDependencies.electron'] = electronPackage.devDependencies?.electron;

    const lock = readJson(root, 'package-lock.json');
    pins['package-lock.json examples/electron devDependencies.electron'] = lock.packages?.['examples/electron']?.devDependencies?.electron;
    pins['package-lock.json node_modules/electron version'] = lock.packages?.['node_modules/electron']?.version;

    const expected = pins['examples/electron/package.json devDependencies.electron'];
    for (const [name, value] of Object.entries(pins)) {
        if (value === undefined) {
            problems.push(`${name} is missing.`);
        } else if (!EXACT_VERSION.test(value)) {
            problems.push(`${name} must be an exact version, found "${value}".`);
        } else if (value !== expected) {
            problems.push(`${name} is ${value}, but examples/electron/package.json pins ${expected}.`);
        }
    }

    const electronRebuild = electronPackage.scripts?.rebuild ?? '';
    const browserRebuild = readJson(root, 'examples/browser/package.json').scripts?.rebuild ?? '';
    const electronModules = MODULES_OPTION.exec(electronRebuild)?.[1];
    const browserModules = MODULES_OPTION.exec(browserRebuild)?.[1];
    if (!electronModules) {
        problems.push('examples/electron rebuild script passes no --modules list.');
    }
    if (!browserModules) {
        problems.push('examples/browser rebuild script passes no --modules list: rebuild:browser would not restore the Electron builds.');
    }
    if (electronModules && browserModules && electronModules !== browserModules) {
        problems.push(`The --modules lists differ: electron "${electronModules}", browser "${browserModules}". rebuild:browser only restores the modules it lists.`);
    }
    for (const [name, modules] of [['examples/electron', electronModules], ['examples/browser', browserModules]]) {
        if (modules && !modules.split(',').includes(REQUIRED_MODULE)) {
            problems.push(`The rebuild script of ${name} does not list ${REQUIRED_MODULE}.`);
        }
    }
    return problems;
}

module.exports = { findElectronPinProblems };

if (require.main === module) {
    const root = path.resolve(process.argv[2] ?? path.join(__dirname, '..'));
    const problems = findElectronPinProblems(root);
    if (problems.length > 0) {
        console.error('Electron pins are inconsistent:');
        for (const problem of problems) {
            console.error(`  - ${problem}`);
        }
        process.exitCode = 1;
    } else {
        console.log('Electron pins are consistent.');
    }
}
