#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Sound Git-tree-SHA validator and incremental TypeScript build helper for CI caches.
 *
 * Problem:
 *   `actions/cache` restores `lib/` and `tsconfig.tsbuildinfo` with archived mtimes that are older
 *   than `actions/checkout`'s freshly written source files, forcing `tsc --build` to re-check or
 *   re-emit unchanged packages. Meanwhile `npm run compile` spawns ~113 separate `tsc --project .`
 *   processes (~3–5 min on Linux, ~13 min on macOS-x64).
 *
 * Solution:
 *   - `save`: records exact Git object hashes (`git rev-parse HEAD:<path>`) for global build
 *     inputs (`package-lock.json`, `configs`, `lerna.json`, `scripts/compile-references.js`) and
 *     every workspace package directory into `.qaap-ts-build-cache-manifest.json`.
 *   - `restore`: compares the current checkout's Git object hashes against the cached manifest and
 *     propagates dirtiness along `tsconfig.json` project references. Only packages whose own tree
 *     AND transitive dependencies are 100% identical to the cached manifest have their
 *     `tsconfig.tsbuildinfo` mtime bumped slightly ahead of checkout so `tsc --build` skips them
 *     in milliseconds; every changed or transitively affected package stays dirty and recompiles.
 *   - `compile`: runs a single-process `tsc -b` over all workspace packages that have a `compile`
 *     script + `tsconfig.json`, followed by any custom non-tsc build steps (such as
 *     `packages/qaap-plugins/scripts/build-office-apps.mjs`).
 */
'use strict';

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_FILENAME = path.join('node_modules', '.cache', 'qaap-ts-build-cache-manifest.json');
const GLOBAL_PATHS = [
    'package-lock.json',
    'lerna.json',
    'configs',
    'scripts/compile-references.js',
];
const WORKSPACE_ROOTS = ['dev-packages', 'packages', 'examples'];

function gitRevParse(repoRoot, spec) {
    try {
        return execFileSync('git', ['rev-parse', '--verify', spec], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch {
        return undefined;
    }
}

/** Discover all workspace package directories (POSIX relative paths) with a tsconfig.json. */
export function discoverTsPackages(repoRoot) {
    const pkgs = [];
    for (const parent of WORKSPACE_ROOTS) {
        const parentAbs = path.join(repoRoot, parent);
        if (!fs.existsSync(parentAbs)) {
            continue;
        }
        for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue;
            }
            const rel = `${parent}/${entry.name}`;
            if (fs.existsSync(path.join(repoRoot, rel, 'tsconfig.json'))) {
                pkgs.push(rel);
            }
        }
    }
    pkgs.sort();
    return pkgs;
}

/** Parse `references` from a package's tsconfig.json into POSIX relative repo paths. */
export function readTsReferences(repoRoot, pkgRel) {
    const tsconfigPath = path.join(repoRoot, pkgRel, 'tsconfig.json');
    if (!fs.existsSync(tsconfigPath)) {
        return [];
    }
    try {
        // Strip single-line // comments (some tsconfigs allow JSONC).
        const raw = fs.readFileSync(tsconfigPath, 'utf8').replace(/^\s*\/\/.*$/gm, '');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed.references)) {
            return [];
        }
        const refs = [];
        const pkgAbs = path.join(repoRoot, pkgRel);
        for (const ref of parsed.references) {
            if (!ref || typeof ref.path !== 'string') {
                continue;
            }
            const resolved = path.resolve(pkgAbs, ref.path);
            const rel = path.relative(repoRoot, resolved).split(path.sep).join('/');
            if (!rel.startsWith('..')) {
                refs.push(rel);
            }
        }
        return refs;
    } catch {
        return [];
    }
}

export function buildManifest(repoRoot) {
    const globals = {};
    for (const p of GLOBAL_PATHS) {
        globals[p] = gitRevParse(repoRoot, `HEAD:${p}`) ?? '';
    }
    const packages = {};
    for (const pkgRel of discoverTsPackages(repoRoot)) {
        const buildInfo = path.join(repoRoot, pkgRel, 'tsconfig.tsbuildinfo');
        if (!fs.existsSync(buildInfo)) {
            continue;
        }
        const treeSha = gitRevParse(repoRoot, `HEAD:${pkgRel}`);
        if (treeSha) {
            packages[pkgRel] = treeSha;
        }
    }
    return {
        version: 1,
        nodeMajor: process.versions.node.split('.')[0],
        platform: process.platform,
        globals,
        packages,
    };
}

/**
 * Determine which packages are provably unchanged (self + all transitive tsconfig references
 * match the cached Git tree SHAs and no global build input changed).
 */
export function computeCleanPackages(repoRoot, manifest) {
    if (!manifest || manifest.version !== 1) {
        return { clean: new Set(), total: 0, reason: 'missing-or-incompatible-manifest' };
    }
    for (const p of GLOBAL_PATHS) {
        const current = gitRevParse(repoRoot, `HEAD:${p}`) ?? '';
        if (!current || current !== manifest.globals?.[p]) {
            return { clean: new Set(), total: 0, reason: `global-changed:${p}` };
        }
    }

    const allPkgs = discoverTsPackages(repoRoot);
    const currentTree = new Map();
    const refsMap = new Map();
    for (const pkgRel of allPkgs) {
        currentTree.set(pkgRel, gitRevParse(repoRoot, `HEAD:${pkgRel}`) ?? '');
        refsMap.set(pkgRel, readTsReferences(repoRoot, pkgRel));
    }

    const memo = new Map();
    const visiting = new Set();
    const isClean = pkgRel => {
        if (memo.has(pkgRel)) {
            return memo.get(pkgRel);
        }
        if (visiting.has(pkgRel)) {
            return false;
        }
        visiting.add(pkgRel);
        const expected = manifest.packages?.[pkgRel];
        const actual = currentTree.get(pkgRel);
        const buildInfo = path.join(repoRoot, pkgRel, 'tsconfig.tsbuildinfo');
        const libDir = path.join(repoRoot, pkgRel, 'lib');
        let ok = Boolean(
            expected
            && actual
            && expected === actual
            && fs.existsSync(buildInfo)
            && fs.existsSync(libDir),
        );
        if (ok) {
            for (const dep of refsMap.get(pkgRel) ?? []) {
                if (!isClean(dep)) {
                    ok = false;
                    break;
                }
            }
        }
        visiting.delete(pkgRel);
        memo.set(pkgRel, ok);
        return ok;
    };

    const clean = new Set();
    for (const pkgRel of allPkgs) {
        if (isClean(pkgRel)) {
            clean.add(pkgRel);
        }
    }
    return { clean, total: allPkgs.length, reason: 'ok' };
}

export function restoreCacheTimestamps(repoRoot, nowSeconds = Date.now() / 1000) {
    const manifestPath = path.join(repoRoot, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) {
        return { cleanCount: 0, total: 0, reason: 'no-manifest' };
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
        return { cleanCount: 0, total: 0, reason: 'invalid-manifest' };
    }
    const { clean, total, reason } = computeCleanPackages(repoRoot, manifest);
    if (reason !== 'ok') {
        return { cleanCount: 0, total, reason };
    }
    // Set clean tsconfig.tsbuildinfo mtimes slightly ahead of checkout so `tsc -b` skips them.
    // Set dirty packages to epoch+1s so `tsc -b` always checks/rebuilds them cleanly.
    const freshTime = nowSeconds + 2;
    const staleTime = 1;
    const allPkgs = discoverTsPackages(repoRoot);
    for (const pkgRel of allPkgs) {
        const buildInfo = path.join(repoRoot, pkgRel, 'tsconfig.tsbuildinfo');
        if (!fs.existsSync(buildInfo)) {
            continue;
        }
        try {
            if (clean.has(pkgRel)) {
                fs.utimesSync(buildInfo, freshTime, freshTime);
            } else {
                fs.utimesSync(buildInfo, staleTime, staleTime);
            }
        } catch {
            // Ignore permission/stat edge cases; tsc will fall back to normal incremental checks.
        }
    }
    return { cleanCount: clean.size, total, reason: 'ok' };
}

/**
 * Compile `packages` (POSIX repo-relative directories) with one `tsc -b` process, keeping the steps
 * their npm `compile` scripts run around TypeScript: `precompile` generators, `ts-clean-dangling`
 * (a deleted spec left in `lib/` would still be executed by Mocha) and the office apps build.
 */
export function compilePackages(repoRoot, packages, env = process.env) {
    const run = (args, cwd = repoRoot) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit', env });
    const cleanable = [];
    for (const pkgRel of packages) {
        const scripts = JSON.parse(fs.readFileSync(path.join(repoRoot, pkgRel, 'package.json'), 'utf8')).scripts ?? {};
        if (scripts.precompile) {
            execSync(scripts.precompile, { cwd: path.join(repoRoot, pkgRel), stdio: 'inherit', env });
        }
        // The example apps bundle into lib/ and compile with a bare `tsc -b`: never clean those.
        if (/\btheiaext compile\b/.test(scripts.compile ?? '')) {
            cleanable.push(pkgRel);
        }
    }
    if (cleanable.length > 0) {
        run([path.join(repoRoot, 'dev-packages', 'private-ext-scripts', 'bin', 'theia-ts-clean.js'), ...cleanable]);
    }
    run([path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-b', ...packages]);
    // Custom non-tsc build step of @theia/qaap-plugins.
    if (packages.includes('packages/qaap-plugins')) {
        const pluginsDir = path.join(repoRoot, 'packages', 'qaap-plugins');
        const officeScript = path.join(pluginsDir, 'scripts', 'build-office-apps.mjs');
        if (fs.existsSync(officeScript)) {
            run([officeScript], pluginsDir);
        }
    }
}

function runIncrementalCompile(repoRoot) {
    const tsPackages = discoverTsPackages(repoRoot).filter(pkgRel => {
        const pkgJsonPath = path.join(repoRoot, pkgRel, 'package.json');
        if (!fs.existsSync(pkgJsonPath)) {
            return false;
        }
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        return Boolean(pkg?.scripts?.compile);
    });
    const t0 = Date.now();
    console.log(`[qaap-ts-cache] Running single-process tsc -b across ${tsPackages.length} packages...`);
    compilePackages(repoRoot, tsPackages);
    console.log(`[qaap-ts-cache] Incremental compile completed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function main() {
    const cmd = process.argv[2];
    if (cmd === 'save') {
        const manifest = buildManifest(ROOT);
        const target = path.join(ROOT, MANIFEST_FILENAME);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `${JSON.stringify(manifest, undefined, 2)}\n`);
        console.log(`[qaap-ts-cache] Saved manifest for ${Object.keys(manifest.packages).length} packages.`);
        return;
    }
    if (cmd === 'restore') {
        const result = restoreCacheTimestamps(ROOT);
        console.log(`[qaap-ts-cache] Restore (${result.reason}): ${result.cleanCount}/${result.total} packages marked up-to-date.`);
        return;
    }
    if (cmd === 'compile') {
        runIncrementalCompile(ROOT);
        return;
    }
    console.error('Usage: qaap-ts-cache-sync.mjs <save|restore|compile>');
    process.exit(2);
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
