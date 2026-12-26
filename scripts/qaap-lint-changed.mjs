#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Low-memory, changed-files-only ESLint runner for local development and parallel agents.
 *
 * Problem:
 *   `npm run lint` and `qaap:lint` run ESLint across entire packages (hundreds of files per
 *   package). With `@typescript-eslint/parser`, each ESLint process builds a full TypeScript
 *   program (1.5-2.5 GB RAM), so 2-4 parallel agents linting simultaneously thrash swap on an
 *   18 GB machine even when each agent only edited 1-5 files.
 *
 * Solution:
 *   Collect only changed `.ts`/`.tsx` files (git diff vs `<baseRef>` + staged/unstaged/untracked),
 *   group them by workspace package, and invoke `eslint --cache` solely on those files with a
 *   shared cache directory under `node_modules/.cache/eslint/` and a bounded V8 heap
 *   (`--max-old-space-size=2048` by default).
 *
 * Usage:
 *   node scripts/qaap-lint-changed.mjs [--base <ref>] [--concurrency <N>] [--max-heap-mb <N>] [--dry-run]
 */
'use strict';

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import eslintRatchet from './qaap-eslint-ratchet.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_ROOTS = new Set(['packages', 'dev-packages', 'examples']);
const LINTABLE_EXT = /\.(?:ts|tsx)$/;

export function collectChangedTsFiles(repoRoot, baseRef) {
    const files = new Set();
    const runGit = args => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Never mistake a failed comparison (missing ref, shallow clone) for "nothing changed".
    const diffWithBase = args => {
        try {
            return runGit([...args, `${baseRef}...HEAD`]);
        } catch (error) {
            throw new Error(`Cannot compare HEAD with "${baseRef}"; fetch it or pass another base ref. ${error.stderr ?? error.message}`.trim());
        }
    };
    if (baseRef) {
        for (const line of diffWithBase(['diff', '--name-only', '--diff-filter=ACMR']).split(/\r?\n/)) {
            if (line.trim()) { files.add(line.trim()); }
        }
    }
    for (const line of runGit(['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']).split(/\r?\n/)) {
        if (line.trim()) { files.add(line.trim()); }
    }
    for (const line of runGit(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/)) {
        if (line.trim()) { files.add(line.trim()); }
    }
    return [...files]
        .map(f => f.replace(/\\/g, '/'))
        .filter(f => LINTABLE_EXT.test(f) && fs.existsSync(path.join(repoRoot, f)))
        .sort();
}

/**
 * Group repo-relative TS/TSX file paths by workspace package directory (`<root>/<pkg>`), keeping
 * only files under `src/` or `test/` inside packages that declare a `lint` script.
 */
export function groupFilesByPackage(repoRoot, repoRelativeFiles) {
    const groups = new Map();
    const lintablePkgCache = new Map();

    const hasLintScript = pkgRel => {
        if (lintablePkgCache.has(pkgRel)) {
            return lintablePkgCache.get(pkgRel);
        }
        const pkgJson = path.join(repoRoot, pkgRel, 'package.json');
        let ok = false;
        if (fs.existsSync(pkgJson)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
                ok = Boolean(parsed?.scripts?.lint);
            } catch {
                ok = false;
            }
        }
        lintablePkgCache.set(pkgRel, ok);
        return ok;
    };

    for (const raw of repoRelativeFiles) {
        const normalized = raw.replace(/\\/g, '/');
        const parts = normalized.split('/');
        if (parts.length < 4 || !WORKSPACE_ROOTS.has(parts[0])) {
            continue;
        }
        const pkgRel = `${parts[0]}/${parts[1]}`;
        const subDir = parts[2];
        if (subDir !== 'src' && subDir !== 'test') {
            continue;
        }
        if (!hasLintScript(pkgRel)) {
            continue;
        }
        const pkgRelativeFile = parts.slice(2).join('/');
        let list = groups.get(pkgRel);
        if (!list) {
            list = [];
            groups.set(pkgRel, list);
        }
        list.push(pkgRelativeFile);
    }

    for (const list of groups.values()) {
        list.sort();
    }
    return groups;
}

export function buildBoundedEnv(baseEnv, maxHeapMb) {
    const current = baseEnv.NODE_OPTIONS ?? '';
    const nodeOptions = /--max[-_]old[-_]space[-_]size\b/.test(current)
        ? current
        : `${current} --max-old-space-size=${maxHeapMb}`.trim();
    return {
        ...baseEnv,
        NODE_OPTIONS: nodeOptions,
    };
}

export function parseArgs(argv) {
    const opts = {
        base: 'origin/master',
        concurrency: 1,
        maxHeapMb: 2048,
        fix: false,
        dryRun: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--base' && argv[i + 1]) {
            opts.base = argv[++i];
        } else if (arg === '--concurrency' && argv[i + 1]) {
            opts.concurrency = Number.parseInt(argv[++i], 10);
        } else if (arg === '--max-heap-mb' && argv[i + 1]) {
            opts.maxHeapMb = Number.parseInt(argv[++i], 10);
        } else if (arg === '--fix') {
            opts.fix = true;
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
        throw new Error(`Invalid --concurrency: ${opts.concurrency}`);
    }
    if (!Number.isInteger(opts.maxHeapMb) || opts.maxHeapMb < 512) {
        throw new Error(`Invalid --max-heap-mb: ${opts.maxHeapMb}`);
    }
    return opts;
}

/** Autofixes of the qaap lint backlog are unsafe (see `qaap-eslint-ratchet.js`): turn those rules off when fixing. */
export function unsafeFixOverrides(pkgRel) {
    return pkgRel.startsWith('packages/qaap-') ? eslintRatchet.backlog.flatMap(rule => ['--rule', `${rule}: off`]) : [];
}

function runEslintForPackage(eslintBin, pkgRel, files, opts) {
    return new Promise(resolve => {
        const pkgDir = path.join(ROOT, pkgRel);
        const cacheDir = path.join(ROOT, 'node_modules', '.cache', 'eslint');
        fs.mkdirSync(cacheDir, { recursive: true });
        const cacheFile = path.join(cacheDir, `${pkgRel.replace(/\//g, '__')}.eslintcache`);
        const args = [
            eslintBin,
            '--cache',
            '--cache-location',
            cacheFile,
            '--no-error-on-unmatched-pattern',
        ];
        if (opts.fix) {
            args.push('--fix', ...unsafeFixOverrides(pkgRel));
        }
        args.push(...files);

        const t0 = Date.now();
        const child = spawn(process.execPath, args, {
            cwd: pkgDir,
            stdio: 'inherit',
            env: buildBoundedEnv(process.env, opts.maxHeapMb),
        });
        child.on('error', err => {
            console.error(`[qaap-lint-changed] Failed to run eslint for ${pkgRel}: ${err.message}`);
            resolve({ pkgRel, code: 1, durationMs: Date.now() - t0 });
        });
        child.on('close', code => {
            resolve({ pkgRel, code: code ?? 1, durationMs: Date.now() - t0 });
        });
    });
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log([
            'Usage: node scripts/qaap-lint-changed.mjs [--base <ref>] [--concurrency <N>] [--max-heap-mb <N>] [--fix] [--dry-run]',
            'Lints only changed .ts/.tsx files with bounded heap and persistent cache.',
        ].join('\n'));
        return;
    }

    const changedFiles = collectChangedTsFiles(ROOT, opts.base);
    const groups = groupFilesByPackage(ROOT, changedFiles);
    const entries = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));

    if (entries.length === 0) {
        console.log(`[qaap-lint-changed] No changed lintable TS/TSX files vs ${opts.base}.`);
        return;
    }

    const totalFiles = entries.reduce((sum, [, files]) => sum + files.length, 0);
    console.log(`[qaap-lint-changed] Linting ${totalFiles} changed file(s) across ${entries.length} package(s) (concurrency=${opts.concurrency}, maxHeap=${opts.maxHeapMb}MB).`);
    if (opts.dryRun) {
        for (const [pkgRel, files] of entries) {
            console.log(`  ${pkgRel}: ${files.join(', ')}`);
        }
        return;
    }

    const eslintBin = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');
    if (!fs.existsSync(eslintBin)) {
        console.error(`[qaap-lint-changed] Missing eslint binary at ${eslintBin}.`);
        process.exit(2);
    }

    const t0 = Date.now();
    let next = 0;
    const results = [];
    await Promise.all(Array.from({ length: Math.min(opts.concurrency, entries.length) }, async () => {
        while (next < entries.length) {
            const [pkgRel, files] = entries[next++];
            const res = await runEslintForPackage(eslintBin, pkgRel, files, opts);
            results.push(res);
        }
    }));

    const failed = results.filter(r => r.code !== 0);
    console.log(`[qaap-lint-changed] Finished in ${((Date.now() - t0) / 1000).toFixed(1)}s (${results.length - failed.length}/${results.length} packages clean).`);
    if (failed.length > 0) {
        console.error(`[qaap-lint-changed] Failed packages: ${failed.map(f => f.pkgRel).join(', ')}`);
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
