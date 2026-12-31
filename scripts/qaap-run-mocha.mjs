#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Lightweight Mocha runner for `@theia/qaap-*` packages without default Istanbul (`nyc`)
 * instrumentation overhead.
 *
 * Problem:
 *   `theiaext test` and package-local `nyc mocha` scripts wrap every unit test invocation in `nyc`
 *   with `configs/nyc.json` (`"all": true`, HTML + LCOV reporters). That spawns an extra Node
 *   parent process, instruments every `.ts` source file, and writes `.nyc_output/` + `coverage/`
 *   reports on every local agent and CI run even though no workflow consumes coverage.
 *
 * Solution:
 *   Invoke `mocha --config ../../configs/mocharc.yml` directly by default (preserving package
 *   `package.json` `mocha.require` entries automatically), and opt into `nyc` only when
 *   `QAAP_COVERAGE=1` or `--coverage` is explicitly passed.
 *
 * Usage (from a package directory, e.g. `packages/qaap-work-hub`):
 *   node ../../scripts/qaap-run-mocha.mjs [extra mocha args...]
 *   QAAP_COVERAGE=1 node ../../scripts/qaap-run-mocha.mjs
 */
'use strict';

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SPEC_GLOB = './lib/**/*.*spec.js';

/**
 * - Node 25+ has its own global `localStorage` and `sessionStorage`. Specs of browser code expect those globals only
 *   from jsdom, as on Node 24.
 * - React work that outlives a spec's jsdom must not fail the next test: see `qaap-spec-react-scheduler.cjs`.
 */
export const SPEC_NODE_FLAGS = [
    '--no-experimental-webstorage',
    '--require', path.join(ROOT, 'scripts', 'qaap-spec-react-scheduler.cjs'),
];

export function hasCompiledSpecs(pkgDir) {
    const libDir = path.join(pkgDir, 'lib');
    if (!fs.existsSync(libDir)) {
        return false;
    }
    const stack = [libDir];
    while (stack.length > 0) {
        const cur = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(cur, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const full = path.join(cur, entry.name);
            if (entry.isDirectory()) {
                stack.push(full);
            } else if (entry.isFile() && /\..*spec\.js$/.test(entry.name)) {
                return true;
            }
        }
    }
    return false;
}

export function buildMochaInvocation(argv, env, rootDir = ROOT) {
    let coverage = /^(1|true|yes)$/i.test(env.QAAP_COVERAGE ?? '');
    const passthrough = [];
    let hasExplicitSpecArg = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--coverage') {
            coverage = true;
            continue;
        }
        if (!arg.startsWith('-') && (i === 0 || !['--grep', '-g', '--fgrep', '-f', '--reporter', '-R', '--require', '-r', '--timeout', '-t', '--config'].includes(argv[i - 1]))) {
            hasExplicitSpecArg = true;
        }
        passthrough.push(arg);
    }

    const configPath = path.join(rootDir, 'configs', 'mocharc.yml');
    const mochaBin = path.join(rootDir, 'node_modules', 'mocha', 'bin', 'mocha.js');
    const nycBin = path.join(rootDir, 'node_modules', 'nyc', 'bin', 'nyc.js');
    const mochaArgs = ['--config', configPath, ...passthrough];
    if (!hasExplicitSpecArg) {
        mochaArgs.push(DEFAULT_SPEC_GLOB);
    }

    if (coverage) {
        return {
            coverage: true,
            hasExplicitSpecArg,
            command: process.execPath,
            args: [nycBin, mochaBin, ...mochaArgs],
        };
    }
    return {
        coverage: false,
        hasExplicitSpecArg,
        command: process.execPath,
        args: [mochaBin, ...mochaArgs],
    };
}

function main() {
    const pkgDir = process.cwd();
    const spec = buildMochaInvocation(process.argv.slice(2), process.env, ROOT);
    if (!spec.hasExplicitSpecArg && !hasCompiledSpecs(pkgDir)) {
        console.log(`[qaap-run-mocha] No compiled spec files in ${path.relative(ROOT, pkgDir) || '.'}; skipping.`);
        return;
    }
    const result = spawnSync(spec.command, [...SPEC_NODE_FLAGS, ...spec.args], {
        cwd: pkgDir,
        stdio: 'inherit',
        env: process.env,
    });
    if (result.error) {
        console.error(`[qaap-run-mocha] Failed to spawn mocha: ${result.error.message}`);
        process.exit(1);
    }
    process.exit(result.status ?? 1);
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
