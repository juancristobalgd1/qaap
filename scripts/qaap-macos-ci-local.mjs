#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Local macOS CI leg runner for when GitHub Actions cancels `Build and Test (macos-15, node-22/24)`
 * due to shared macOS runner scarcity.
 *
 * Problem:
 *   When GitHub's `macos-15` runners time out waiting for capacity, agents manually run serial
 *   Mocha across Node 22 and Node 24 (observed up to 1,097 s = 18.3 min in history) and often
 *   forget package-local `mocha.require` flags or saturate 18 GB RAM.
 *
 * Solution:
 *   1. Resolve local Node 22 / Node 24 binaries (from `--nodes`, `$NVM_DIR`, or current `node`).
 *   2. Compute affected packages vs `--base` (`origin/master`) via `scripts/qaap-affected-test-scopes.js`
 *      (or accept explicit `--packages`). As in CI, a change outside packages/ and the docs tests every package.
 *   3. Compile once with single-process `tsc -b` (instead of per-package Lerna spawns).
 *   4. Run each affected package using `scripts/qaap-parallel-mocha.mjs` (bounded `--workers`,
 *      default 2 for 18 GB Macs, with per-worker isolated `TMPDIR` and automatic `package.json`
 *      `mocha.require` loading — no `nyc` overhead).
 *
 * Usage:
 *   node scripts/qaap-macos-ci-local.mjs [--base origin/master] [--nodes 22,24] [--workers 2] [--packages pkg1,pkg2] [--dry-run]
 */
'use strict';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveNvmNodeBinary(major, nvmVersionsDir = path.join(process.env.NVM_DIR || path.join(os.homedir(), '.nvm'), 'versions', 'node')) {
    const currentMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
    if (fs.existsSync(nvmVersionsDir)) {
        const matches = fs.readdirSync(nvmVersionsDir)
            .filter(name => name.startsWith(`v${major}.`))
            .sort((a, b) => {
                const pa = a.slice(1).split('.').map(n => Number.parseInt(n, 10) || 0);
                const pb = b.slice(1).split('.').map(n => Number.parseInt(n, 10) || 0);
                for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
                    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
                    if (diff !== 0) {
                        return diff;
                    }
                }
                return 0;
            });
        for (const dir of matches) {
            const bin = path.join(nvmVersionsDir, dir, 'bin', 'node');
            if (fs.existsSync(bin)) {
                return { major, version: dir, bin };
            }
        }
    }
    if (currentMajor === major) {
        return { major, version: `v${process.versions.node}`, bin: process.execPath };
    }
    return undefined;
}

/**
 * Resolve `--scope=@theia/x`, `@theia/x`, `x` or a package directory to the workspace directory.
 * Uses the names in package.json, because some directories are called otherwise (`private-*`).
 */
export function scopeNameToPackageDir(scopeName, repoRoot = ROOT) {
    const clean = scopeName.replace(/^--scope=/, '').trim().replace(/\/$/, '');
    for (const workspaceRoot of ['packages', 'dev-packages', 'examples']) {
        const rootDir = path.join(repoRoot, workspaceRoot);
        for (const entry of fs.existsSync(rootDir) ? fs.readdirSync(rootDir) : []) {
            const manifest = path.join(rootDir, entry, 'package.json');
            if (!fs.existsSync(manifest)) {
                continue;
            }
            const dir = `${workspaceRoot}/${entry}`;
            const { name } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
            if ([dir, entry, name, name?.replace(/^@theia\//, '')].includes(clean)) {
                return dir;
            }
        }
    }
    return undefined;
}

/** Resolve every scope to its directory; an unknown one is an error, never a skipped test run. */
export function resolvePackageDirs(scopes, repoRoot = ROOT) {
    return scopes.map(scope => {
        const dir = scopeNameToPackageDir(scope, repoRoot);
        if (!dir) {
            throw new Error(`Unknown workspace package: ${scope}`);
        }
        return dir;
    });
}

/** Like `lerna run test`, leave out the packages without a `test` script. */
function hasTestScript(pkgDir) {
    return Boolean(JSON.parse(fs.readFileSync(path.join(ROOT, pkgDir, 'package.json'), 'utf8')).scripts?.test);
}

export function parseArgs(argv) {
    const opts = {
        base: 'origin/master',
        nodes: [22, 24],
        workers: 2,
        packages: [],
        skipCompile: false,
        dryRun: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--base' && argv[i + 1]) {
            opts.base = argv[++i];
        } else if (arg === '--nodes' && argv[i + 1]) {
            opts.nodes = argv[++i].split(',').map(v => Number.parseInt(v.trim(), 10)).filter(n => Number.isInteger(n) && n > 0);
        } else if (arg === '--workers' && argv[i + 1]) {
            opts.workers = Number.parseInt(argv[++i], 10);
        } else if (arg === '--packages' && argv[i + 1]) {
            opts.packages = argv[++i].split(',').map(v => v.trim()).filter(Boolean);
        } else if (arg === '--skip-compile') {
            opts.skipCompile = true;
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    if (!Number.isInteger(opts.workers) || opts.workers < 1) {
        throw new Error(`Invalid --workers: ${opts.workers}`);
    }
    if (opts.nodes.length === 0) {
        throw new Error('At least one Node major version is required via --nodes (e.g. 22,24).');
    }
    return opts;
}

/**
 * The rule of `Test (headless)` in ci-cd.yml: only a change made entirely of packages and documentation tests
 * the affected packages. Anything else (scripts/, configs/, .github/, root manifests) tests every package.
 */
export function needsFullSuite(changedFiles) {
    return changedFiles.some(file => !/^(packages\/|doc\/|docs\/|logo\/|.*\.md$)/.test(file));
}

/** A change CI skips the tests for (`docs_only` in ci-cd.yml). */
export function isDocsOnly(changedFiles) {
    return changedFiles.every(file => /^(doc\/|docs\/|ops\/|logo\/|\.cursor\/|\.claude\/|.*\.md$)/.test(file));
}

/** Every `@theia/*` workspace package with tests, without the example apps: the packages of `npm run test:theia`. */
export function allTestPackageDirs(repoRoot = ROOT) {
    return ['packages', 'dev-packages', 'examples'].flatMap(workspaceRoot => {
        const rootDir = path.join(repoRoot, workspaceRoot);
        return (fs.existsSync(rootDir) ? fs.readdirSync(rootDir).sort() : [])
            .filter(entry => fs.existsSync(path.join(rootDir, entry, 'package.json')))
            .filter(entry => {
                const { name, scripts } = JSON.parse(fs.readFileSync(path.join(rootDir, entry, 'package.json'), 'utf8'));
                return name?.startsWith('@theia/') && !name.startsWith('@theia/example-') && Boolean(scripts?.test);
            })
            .map(entry => `${workspaceRoot}/${entry}`);
    });
}

function resolveAffectedPackageDirs(repoRoot, baseRef) {
    const changed = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { cwd: repoRoot, encoding: 'utf8' })
        .split('\n').filter(Boolean);
    if (isDocsOnly(changed)) {
        return [];
    }
    if (needsFullSuite(changed)) {
        console.log('[qaap-macos-ci-local] The change touches more than packages and docs: testing every package, like CI.');
        return allTestPackageDirs(repoRoot);
    }
    const raw = execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'qaap-affected-test-scopes.js'), baseRef], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, NX_WORKSPACE_ROOT_PATH: repoRoot, NX_DAEMON: 'false' },
    }).trim();
    if (!raw) {
        return [];
    }
    return resolvePackageDirs(raw.split(/\s+/), repoRoot).filter(hasTestScript);
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log([
            'Usage: node scripts/qaap-macos-ci-local.mjs [--base origin/master] [--nodes 22,24] [--workers 2] [--packages p1,p2] [--skip-compile] [--dry-run]',
            'Runs affected package tests locally across Node 22 & 24 with bounded sharded Mocha workers.',
        ].join('\n'));
        return;
    }

    const pkgDirs = opts.packages.length > 0
        ? resolvePackageDirs(opts.packages)
        : resolveAffectedPackageDirs(ROOT, opts.base);

    const nodeRuntimes = opts.nodes.map(major => ({ major, resolved: resolveNvmNodeBinary(major) }));
    const available = nodeRuntimes.filter(n => n.resolved);
    const missing = nodeRuntimes.filter(n => !n.resolved).map(n => n.major);

    console.log(`[qaap-macos-ci-local] Packages (${pkgDirs.length}): ${pkgDirs.join(', ') || '(none)'}`);
    console.log(`[qaap-macos-ci-local] Node runtimes: ${available.map(n => `${n.resolved.version} (${n.resolved.bin})`).join(', ') || '(none)'}`);
    if (missing.length > 0) {
        console.warn(`[qaap-macos-ci-local] WARNING: Node major(s) not installed in nvm: ${missing.join(', ')}`);
    }

    if (pkgDirs.length === 0 || opts.dryRun) {
        return;
    }
    if (missing.length > 0) {
        console.error('[qaap-macos-ci-local] Install the missing Node version(s) or pass --nodes with the ones to test.');
        process.exit(2);
    }

    const baseEnv = {
        ...process.env,
        NX_WORKSPACE_ROOT_PATH: ROOT,
        NX_DAEMON: 'false',
        NODE_OPTIONS: /--max[-_]old[-_]space[-_]size\b/.test(process.env.NODE_OPTIONS ?? '')
            ? process.env.NODE_OPTIONS
            : `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=4096`.trim(),
    };

    if (!opts.skipCompile) {
        console.log('[qaap-macos-ci-local] Compiling the workspace incrementally (single-process tsc -b)...');
        execFileSync(available[0].resolved.bin, [path.join(ROOT, 'scripts', 'qaap-ts-cache-sync.mjs'), 'compile'], {
            cwd: ROOT,
            stdio: 'inherit',
            env: baseEnv,
        });
    }

    let failures = 0;
    const summary = [];
    for (const { resolved } of available) {
        const nodeBinDir = path.dirname(resolved.bin);
        const legEnv = {
            ...baseEnv,
            PATH: `${nodeBinDir}${path.delimiter}${baseEnv.PATH ?? ''}`,
            // npm sets it for `npm test`; the shell specs of packages/process do not load without it.
            npm_node_execpath: resolved.bin,
        };
        const legStart = Date.now();
        let legOk = true;
        console.log(`\n=== macOS (local) ${resolved.version} ===`);
        for (const pkgDir of pkgDirs) {
            const workersForPkg = pkgDir === 'packages/qaap-cloud-workspace' ? opts.workers : 1;
            try {
                execFileSync(resolved.bin, [
                    path.join(ROOT, 'scripts', 'qaap-parallel-mocha.mjs'),
                    '--pkg', pkgDir,
                    '--workers', String(workersForPkg),
                ], {
                    cwd: ROOT,
                    stdio: 'inherit',
                    env: legEnv,
                });
            } catch {
                legOk = false;
                failures++;
            }
        }
        summary.push({
            version: resolved.version,
            status: legOk ? 'PASS' : 'FAIL',
            secs: ((Date.now() - legStart) / 1000).toFixed(1),
        });
    }

    console.log('\n=== macOS (local) summary ===');
    for (const row of summary) {
        console.log(`  ${row.status}  ${row.version}  (${row.secs}s)`);
    }
    if (failures > 0) {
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
