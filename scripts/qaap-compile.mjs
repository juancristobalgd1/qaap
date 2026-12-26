#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Single-process incremental TypeScript (`tsc -b`) compiler for the Qaap monorepo.
 *
 * Problem:
 *   `lerna run compile` spawns ~100+ separate `tsc --project .` Node processes across the
 *   monorepo (~25 for `qaap:compile`). Each process parses `@theia/core` and `typescript` into
 *   its own heap, saturating CPU and RAM when multiple agents run concurrently, and inside nested
 *   worktrees (e.g. `.claude/worktrees/*`) Lerna/Nx can resolve to the outer checkout.
 *
 * Solution:
 *   Invoke a single `tsc -b` process directly over the selected workspace packages so TypeScript
 *   shares one program/AST cache in memory and skips up-to-date project references via
 *   `tsconfig.tsbuildinfo`, then run custom non-tsc build steps (`build-office-apps.mjs`) only
 *   when `@theia/qaap-plugins` is part of the target set.
 *
 * Usage:
 *   node scripts/qaap-compile.mjs                     # all workspace packages with a compile script
 *   node scripts/qaap-compile.mjs --qaap              # @theia/qaap-*, ai-terminal, ai-ide
 *   node scripts/qaap-compile.mjs --changed [ref]     # changed packages + dependents vs ref (default origin/master)
 *   node scripts/qaap-compile.mjs --dry-run           # print resolved tsc -b targets without running
 */
'use strict';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTsPackages, readTsReferences } from './qaap-ts-cache-sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QAAP_COMPILE_EXTRA_PKGS = new Set(['packages/ai-terminal', 'packages/ai-ide']);
const GLOBAL_CONFIG_PREFIXES = ['configs/', 'package-lock.json', 'lerna.json', 'scripts/compile-references.js'];

export function discoverCompilablePackages(repoRoot) {
    return discoverTsPackages(repoRoot).filter(pkgRel => {
        const pkgJsonPath = path.join(repoRoot, pkgRel, 'package.json');
        if (!fs.existsSync(pkgJsonPath)) {
            return false;
        }
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
            return Boolean(pkg?.scripts?.compile);
        } catch {
            return false;
        }
    });
}

export function selectQaapPackages(allPackages) {
    return allPackages.filter(pkgRel =>
        pkgRel.startsWith('packages/qaap-') || QAAP_COMPILE_EXTRA_PKGS.has(pkgRel),
    );
}

/**
 * Compute changed packages plus all transitive reverse dependents (via `tsconfig.json` references)
 * from a list of repo-relative changed file paths. Returns `{ mode: 'all' }` if a shared global
 * build config changed.
 */
export function selectAffectedPackages(repoRoot, allPackages, changedFiles) {
    const pkgSet = new Set(allPackages);
    const normalized = changedFiles
        .map(f => f.replace(/\\/g, '/').trim())
        .filter(Boolean);
    if (normalized.length === 0) {
        return { packages: [], reason: 'no-changed-files' };
    }
    if (normalized.some(f => GLOBAL_CONFIG_PREFIXES.some(p => f === p || f.startsWith(p)))) {
        return { packages: allPackages, reason: 'global-config-changed' };
    }

    const directlyChanged = new Set();
    for (const file of normalized) {
        const parts = file.split('/');
        if (parts.length >= 2) {
            const candidate = `${parts[0]}/${parts[1]}`;
            if (pkgSet.has(candidate)) {
                directlyChanged.add(candidate);
            }
        }
    }
    if (directlyChanged.size === 0) {
        return { packages: [], reason: 'no-package-files-changed' };
    }

    // Build reverse reference adjacency list (dep -> dependents).
    const reverseDeps = new Map();
    for (const pkgRel of allPackages) {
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
        const current = queue.shift();
        for (const dependent of reverseDeps.get(current) ?? []) {
            if (!affected.has(dependent)) {
                affected.add(dependent);
                queue.push(dependent);
            }
        }
    }

    return {
        packages: allPackages.filter(p => affected.has(p)),
        reason: 'affected-packages',
    };
}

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
    if (baseRef) {
        for (const line of runGit(['diff', '--name-only', `${baseRef}...HEAD`]).split(/\r?\n/)) {
            if (line.trim()) {
                files.add(line.trim());
            }
        }
    }
    for (const line of runGit(['diff', '--name-only', 'HEAD']).split(/\r?\n/)) {
        if (line.trim()) {
            files.add(line.trim());
        }
    }
    for (const line of runGit(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)) {
        if (line.trim()) {
            files.add(line.trim());
        }
    }
    return [...files];
}

export function parseArgs(argv) {
    const opts = {
        mode: 'all',
        baseRef: 'origin/master',
        dryRun: false,
        passthroughLernaArgs: [],
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--qaap') {
            opts.mode = 'qaap';
        } else if (arg === '--changed') {
            opts.mode = 'changed';
            if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
                opts.baseRef = argv[++i];
            }
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            opts.passthroughLernaArgs.push(arg);
        }
    }
    return opts;
}

export function ensureBoundedNodeOptions(env) {
    const current = env.NODE_OPTIONS ?? '';
    if (/--max[-_]old[-_]space[-_]size\b/.test(current)) {
        return current;
    }
    return `${current} --max-old-space-size=4096`.trim();
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log([
            'Usage: node scripts/qaap-compile.mjs [--qaap | --changed [baseRef]] [--dry-run]',
            'Single-process incremental `tsc -b` compiler (replaces 100+ parallel lerna tsc processes).',
        ].join('\n'));
        return;
    }

    const env = {
        ...process.env,
        NX_WORKSPACE_ROOT_PATH: ROOT,
        NX_DAEMON: 'false',
        NODE_OPTIONS: ensureBoundedNodeOptions(process.env),
    };

    // Preserve backwards compatibility if a caller forwards lerna flags (e.g. `npm run compile -- --scope ...`).
    if (opts.passthroughLernaArgs.length > 0) {
        const lernaBin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'lerna.cmd' : 'lerna');
        if (opts.dryRun) {
            console.log(`[qaap-compile] dry-run lerna passthrough: ${opts.passthroughLernaArgs.join(' ')}`);
            return;
        }
        execFileSync(lernaBin, ['run', 'compile', ...opts.passthroughLernaArgs], {
            cwd: ROOT,
            stdio: 'inherit',
            env,
        });
        return;
    }

    const allPackages = discoverCompilablePackages(ROOT);
    let targets = allPackages;
    let reason = 'all-packages';

    if (opts.mode === 'qaap') {
        targets = selectQaapPackages(allPackages);
        reason = 'qaap-packages';
    } else if (opts.mode === 'changed') {
        const changedFiles = collectChangedFiles(ROOT, opts.baseRef);
        const affected = selectAffectedPackages(ROOT, allPackages, changedFiles);
        targets = affected.packages;
        reason = affected.reason;
    }

    if (targets.length === 0) {
        console.log(`[qaap-compile] No TypeScript packages to compile (${reason}).`);
        return;
    }

    const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!opts.dryRun && !fs.existsSync(tscBin)) {
        console.error(`[qaap-compile] Missing TypeScript binary at ${tscBin}. Run npm run qaap:worktree:setup or npm ci.`);
        process.exit(2);
    }

    console.log(`[qaap-compile] Single-process tsc -b (${reason}): ${targets.length} target package(s).`);
    if (opts.dryRun) {
        for (const t of targets) {
            console.log(`  ${t}`);
        }
        return;
    }

    const t0 = Date.now();
    execFileSync(process.execPath, [tscBin, '-b', ...targets], {
        cwd: ROOT,
        stdio: 'inherit',
        env,
    });

    // Run custom non-tsc build step of @theia/qaap-plugins when compiled.
    if (targets.includes('packages/qaap-plugins')) {
        const officeScript = path.join(ROOT, 'packages', 'qaap-plugins', 'scripts', 'build-office-apps.mjs');
        if (fs.existsSync(officeScript)) {
            execFileSync(process.execPath, [officeScript], {
                cwd: path.join(ROOT, 'packages', 'qaap-plugins'),
                stdio: 'inherit',
                env,
            });
        }
    }

    console.log(`[qaap-compile] Completed in ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
