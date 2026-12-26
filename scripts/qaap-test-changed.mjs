#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Runs unit tests only for `@theia/qaap-*` packages affected since `<baseRef>` (default
 * `origin/master`), automatically sharding `@theia/qaap-cloud-workspace` via
 * `scripts/qaap-parallel-mocha.mjs` without Lerna/Nx or Istanbul (`nyc`) overhead.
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
import { discoverTsPackages, readTsReferences } from './qaap-ts-cache-sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function collectChangedFiles(repoRoot, baseRef) {
    const files = new Set();
    const runGit = args => {
        try {
            return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
                cwd: repoRoot,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
            });
        } catch {
            return '';
        }
    };
    for (const line of runGit(['diff', '--name-only', `${baseRef}...HEAD`]).split(/\r?\n/)) {
        if (line.trim()) { files.add(line.trim()); }
    }
    for (const line of runGit(['diff', '--name-only', 'HEAD']).split(/\r?\n/)) {
        if (line.trim()) { files.add(line.trim()); }
    }
    for (const line of runGit(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)) {
        if (line.trim()) { files.add(line.trim()); }
    }
    return [...files];
}

export function selectAffectedQaapTestPackages(repoRoot, changedFiles) {
    const allPkgs = discoverTsPackages(repoRoot).filter(p => p.startsWith('packages/qaap-'));
    const pkgSet = new Set(allPkgs);
    const directlyChanged = new Set();
    for (const raw of changedFiles) {
        const file = raw.replace(/\\/g, '/').trim();
        const parts = file.split('/');
        if (parts.length >= 2) {
            const rel = `${parts[0]}/${parts[1]}`;
            if (pkgSet.has(rel)) {
                directlyChanged.add(rel);
            }
        }
    }
    if (directlyChanged.size === 0) {
        return [];
    }
    const reverseDeps = new Map();
    for (const pkgRel of allPkgs) {
        for (const dep of readTsReferences(repoRoot, pkgRel)) {
            let list = reverseDeps.get(dep);
            if (!list) {
                list = [];
                reverseDeps.set(dep, list);
            }
            list.push(pkgRel);
        }
    }
    const affected = new Set(directlyChanged);
    const queue = [...directlyChanged];
    while (queue.length > 0) {
        const cur = queue.shift();
        for (const dep of reverseDeps.get(cur) ?? []) {
            if (!affected.has(dep)) {
                affected.add(dep);
                queue.push(dep);
            }
        }
    }
    return allPkgs.filter(p => affected.has(p));
}

function main() {
    const argv = process.argv.slice(2);
    let baseRef = 'origin/master';
    let workers = Math.max(1, Math.min(3, Math.floor((os.cpus()?.length ?? 4) / 4)));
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

    let failed = 0;
    for (const pkgRel of packages) {
        const pkgAbs = path.join(ROOT, pkgRel);
        try {
            if (pkgRel === 'packages/qaap-cloud-workspace' && workers > 1) {
                execFileSync(process.execPath, [
                    path.join(ROOT, 'scripts', 'qaap-parallel-mocha.mjs'),
                    '--pkg', pkgRel,
                    '--workers', String(workers),
                ], { cwd: ROOT, stdio: 'inherit' });
            } else {
                execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'qaap-run-mocha.mjs')], {
                    cwd: pkgAbs,
                    stdio: 'inherit',
                });
            }
        } catch {
            failed++;
        }
    }
    if (failed > 0) {
        console.error(`[qaap-test-changed] ${failed} package(s) failed.`);
        process.exit(1);
    }
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
