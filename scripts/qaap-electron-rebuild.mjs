#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
/**
 * Runs `theia rebuild:electron` with the arguments of the `rebuild` script of examples/electron.
 *
 * npm nests `cpu-features` under `ssh2` (an optional dependency), so it cannot be resolved from examples/electron.
 * `theia rebuild:electron` resolves each requested module from there and silently skips the ones it cannot find, which
 * would have left cpu-features built for plain Node in the installers. NODE_PATH makes the nested copy resolvable, so it is
 * rebuilt for Electron and restored by `rebuild:browser`, which lists the same modules.
 *
 * Usage (from examples/electron): node ../../scripts/qaap-electron-rebuild.mjs --cacheRoot ../.. --modules a,b,c
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const nodePaths = [];
try {
    nodePaths.push(path.join(path.dirname(require.resolve('ssh2/package.json')), 'node_modules'));
} catch {
    // Without ssh2 there is nothing nested to add: the rebuild then handles the modules it can resolve.
}
if (process.env.NODE_PATH) {
    nodePaths.push(process.env.NODE_PATH);
}

const result = spawnSync('npx', ['--no-install', 'theia', 'rebuild:electron', ...process.argv.slice(2)], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, NODE_PATH: nodePaths.join(path.delimiter) }
});
if (result.error) {
    console.error(result.error);
}
process.exitCode = result.status ?? 1;
