#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Runs unit tests only for `@theia/qaap-*` packages affected since `<baseRef>` (default
 * `origin/master`), all of them through one worker pool (`scripts/qaap-parallel-mocha.mjs`) without Lerna/Nx or Istanbul (`nyc`) overhead.
 *
 * Usage:
 *   node scripts/qaap-test-changed.mjs [--base <ref>] [--workers <N>] [--dry-run]
 */
'use strict';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedFiles, selectAffectedPackages } from './qaap-compile.mjs';
import { discoverTsPackages } from './qaap-ts-cache-sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Affected `packages/qaap-*`. Dependents are followed through every workspace package, so a change
 * in e.g. `packages/core` also selects the qaap packages that reference it.
 */
export function selectAffectedQaapTestPackages(repoRoot, changedFiles) {
    return selectAffectedPackages(repoRoot, discoverTsPackages(repoRoot), changedFiles).packages
        .filter(pkgRel => pkgRel.startsWith('packages/qaap-'));
}

function main() {
    const argv = process.argv.slice(2);
    let baseRef = 'origin/master';
    let workers = Math.max(1, Math.min(4, Math.floor((os.cpus()?.length ?? 4) / 3)));
    let dryRun = false;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--base' && argv[i + 1]) {
            baseRef = argv[++i];
        } else if (argv[i] === '--workers' && argv[i + 1]) {
            workers = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
        } else if (argv[i] === '--dry-run') {
            dryRun = true;
        }
    }

    const changedFiles = collectChangedFiles(ROOT, baseRef);
    const packages = selectAffectedQaapTestPackages(ROOT, changedFiles);
    if (packages.length === 0) {
        console.log(`[qaap-test-changed] No changed @theia/qaap-* packages vs ${baseRef}.`);
        return;
    }

    console.log(`[qaap-test-changed] Running ${packages.length} affected package(s): ${packages.join(', ')}`);
    if (dryRun) {
        return;
    }

    try {
        execFileSync(process.execPath, [
            path.join(ROOT, 'scripts', 'qaap-parallel-mocha.mjs'),
            ...packages.flatMap(pkgRel => ['--pkg', pkgRel]),
            '--workers', String(workers),
            // Tests went over Mocha's 2 s limit with 3 on Windows runners.
            '--shards-per-worker', process.platform === 'win32' ? '1' : '3',
        ], { cwd: ROOT, stdio: 'inherit' });
    } catch (error) {
        // The runner already printed which shards failed.
        process.exit(error.status || 1);
    }
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
