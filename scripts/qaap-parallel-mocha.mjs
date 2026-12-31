#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Runs the compiled Mocha suites of one or more workspace packages through a pool of N isolated worker
 * processes. The longest suite (`qaap-cloud-workspace`) is cut into size-balanced shards, one per worker unless
 * `--shards-per-worker` asks for more: file size predicts duration poorly, and a worker that finishes takes the
 * next job, so finer shards leave less idle time. CI keeps one: every extra process loads its modules cold.
 *
 * Why: `@theia/qaap-cloud-workspace` has 550+ spec files (~7,350 tests) that otherwise execute in
 * a single serial Mocha process (~5 min on Linux, ~12–15 min on Windows). Bin-packing specs into
 * shards by file size (Longest Processing Time first) balances wall time across cores, while
 * sorting each shard's files alphabetically preserves the standard Mocha module load order. Each
 * worker runs with an isolated TMPDIR so concurrent specs never collide in temp files.
 *
 * Usage:
 *   node scripts/qaap-parallel-mocha.mjs --pkg packages/qaap-cloud-workspace --workers 3
 *   node scripts/qaap-parallel-mocha.mjs --pkg packages/qaap-shared-core --pkg packages/qaap-composer --workers 4 --shards-per-worker 3
 */
'use strict';

import { spawn } from 'node:child_process';
import { SPEC_NODE_FLAGS } from './qaap-run-mocha.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Packages whose suite can be cut. Others run whole: `qaap-shared-core`, for example, has a circular import
 * that only resolves in the load order of the full suite.
 */
const SHARDABLE_PACKAGES = new Set(['qaap-cloud-workspace']);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Recursively collect compiled `*.*spec.js` files under `dir` with their byte sizes. */
export function discoverSpecEntries(dir) {
    if (!fs.existsSync(dir)) {
        return [];
    }
    const results = [];
    const stack = [dir];
    while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(fullPath);
            } else if (entry.isFile() && /\..*spec\.js$/.test(entry.name)) {
                const stat = fs.statSync(fullPath);
                results.push({ file: fullPath, size: stat.size });
            }
        }
    }
    results.sort((a, b) => a.file.localeCompare(b.file));
    return results;
}

/**
 * Greedy LPT (Longest Processing Time) bin-packing into `workers` balanced shards, then sort each
 * shard alphabetically so Mocha loads files in deterministic standard order.
 */
export function buildShards(entries, workers) {
    const count = Math.min(workers, entries.length);
    if (count <= 0) {
        return [];
    }
    const sortedBySize = [...entries].sort((a, b) => (b.size - a.size) || a.file.localeCompare(b.file));
    const bins = Array.from({ length: count }, () => ({ totalSize: 0, files: [] }));
    for (const entry of sortedBySize) {
        bins.sort((a, b) => (a.totalSize - b.totalSize) || (a.files.length - b.files.length));
        bins[0].files.push(entry.file);
        bins[0].totalSize += entry.size;
    }
    return bins
        .map(bin => bin.files.sort((a, b) => a.localeCompare(b)))
        .filter(files => files.length > 0);
}

/** Read package-local `mocha.require` entries (if any) from package.json. */
export function readPackageMochaRequires(pkgDir) {
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) {
        return [];
    }
    try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        const req = pkg?.mocha?.require;
        if (Array.isArray(req)) {
            return req.filter(item => typeof item === 'string' && item.length > 0);
        }
        if (typeof req === 'string' && req.length > 0) {
            return [req];
        }
    } catch {
        // Fall through to empty requires.
    }
    return [];
}

/** The spec files of a package as one or more pool jobs. */
export function planShards(pkg, entries, workers, shardsPerWorker = 1) {
    return buildShards(entries, workers > 1 && SHARDABLE_PACKAGES.has(path.basename(pkg)) ? workers * shardsPerWorker : 1);
}

/** Runs `run(job)` for every job, at most `workers` at a time, and returns the results in job order. */
export async function runPool(jobs, workers, run) {
    const results = new Array(jobs.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, async () => {
        while (next < jobs.length) {
            const index = next++;
            results[index] = await run(jobs[index]);
        }
    }));
    return results;
}

export function parseArgs(argv) {
    const parsed = { pkgs: [], workers: 2, shardsPerWorker: 1, reporter: 'dot' };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--pkg' && argv[i + 1]) {
            parsed.pkgs.push(argv[++i]);
        } else if (arg === '--workers' && argv[i + 1]) {
            parsed.workers = Number.parseInt(argv[++i], 10);
        } else if (arg === '--shards-per-worker' && argv[i + 1]) {
            parsed.shardsPerWorker = Number.parseInt(argv[++i], 10);
        } else if (arg === '--reporter' && argv[i + 1]) {
            parsed.reporter = argv[++i];
        }
    }
    if (parsed.pkgs.length === 0) {
        throw new Error('Usage: qaap-parallel-mocha.mjs --pkg <package-dir> [--pkg <package-dir>...] --workers <N>');
    }
    if (!Number.isInteger(parsed.workers) || parsed.workers < 1) {
        throw new Error(`Invalid --workers value: ${parsed.workers}`);
    }
    if (!Number.isInteger(parsed.shardsPerWorker) || parsed.shardsPerWorker < 1) {
        throw new Error(`Invalid --shards-per-worker value: ${parsed.shardsPerWorker}`);
    }
    return parsed;
}

function runShard(mochaBin, configPath, pkgDir, extraRequires, reporter, files, shardId) {
    return new Promise(resolve => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `qaap-mocha-s${shardId}-`));
        const args = [...SPEC_NODE_FLAGS, mochaBin, '--config', configPath, '--reporter', reporter];
        for (const req of extraRequires) {
            args.push('--require', req);
        }
        for (const file of files) {
            args.push(path.relative(pkgDir, file));
        }
        const startedAt = Date.now();
        const child = spawn(process.execPath, args, {
            cwd: pkgDir,
            env: {
                ...process.env,
                TMPDIR: tmpDir,
                TEMP: tmpDir,
                TMP: tmpDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', err => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            resolve({ shardId, code: 1, stdout, stderr: `${stderr}\n${err.message}`, durationMs: Date.now() - startedAt, count: files.length });
        });
        child.on('close', code => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            resolve({ shardId, code: code ?? 1, stdout, stderr, durationMs: Date.now() - startedAt, count: files.length });
        });
    });
}

function extractCounts(output) {
    let passing = 0;
    let pending = 0;
    let failing = 0;
    for (const m of output.matchAll(/(\d+)\s+passing/g)) {
        passing += Number.parseInt(m[1], 10);
    }
    for (const m of output.matchAll(/(\d+)\s+pending/g)) {
        pending += Number.parseInt(m[1], 10);
    }
    for (const m of output.matchAll(/(\d+)\s+failing/g)) {
        failing += Number.parseInt(m[1], 10);
    }
    return { passing, pending, failing };
}

function printShard(job, res) {
    const counts = extractCounts(`${res.stdout}\n${res.stderr}`);
    const sec = (res.durationMs / 1000).toFixed(1);
    console.log(`[qaap-parallel-mocha] ${job.pkg} shard ${job.index}/${job.total}: exit=${res.code}, ${counts.passing} passing, ${counts.pending} pending, ${counts.failing} failing (${sec}s, ${res.count} files)`);
    if (res.code !== 0) {
        if (res.stdout.trim()) {
            console.error(res.stdout);
        }
        if (res.stderr.trim()) {
            console.error(res.stderr);
        }
    }
    return counts;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const mochaBin = path.join(ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js');
    const configPath = path.join(ROOT, 'configs', 'mocharc.yml');

    if (!fs.existsSync(mochaBin)) {
        console.error(`[qaap-parallel-mocha] Missing mocha binary at ${mochaBin}`);
        process.exit(2);
    }

    const jobs = [];
    for (const pkg of opts.pkgs) {
        const pkgDir = path.resolve(ROOT, pkg);
        const entries = discoverSpecEntries(path.join(pkgDir, 'lib'));
        if (entries.length === 0) {
            console.log(`[qaap-parallel-mocha] No compiled spec files found in ${path.join(pkgDir, 'lib')}`);
            continue;
        }
        const shards = planShards(pkg, entries, opts.workers, opts.shardsPerWorker);
        const requires = readPackageMochaRequires(pkgDir);
        const size = entries.reduce((sum, entry) => sum + entry.size, 0) / shards.length;
        console.log(`[qaap-parallel-mocha] ${pkg}: ${entries.length} spec files in ${shards.length} shard(s)`);
        shards.forEach((files, idx) => jobs.push({ pkg, pkgDir, requires, files, size, index: idx + 1, total: shards.length }));
    }
    // Longest first, so a big job never starts last and runs alone.
    jobs.sort((a, b) => b.size - a.size);

    const t0 = Date.now();
    const totals = { passing: 0, pending: 0, failing: 0 };
    const results = await runPool(jobs, opts.workers, async job => {
        const res = await runShard(mochaBin, configPath, job.pkgDir, job.requires, opts.reporter, job.files, `${path.basename(job.pkg)}-${job.index}`);
        const counts = printShard(job, res);
        for (const key of Object.keys(totals)) {
            totals[key] += counts[key];
        }
        return res;
    });

    const failed = jobs.filter((_job, idx) => results[idx].code !== 0);
    console.log(`[qaap-parallel-mocha] ${totals.passing} passing, ${totals.pending} pending, ${totals.failing} failing in ${((Date.now() - t0) / 1000).toFixed(1)}s (${jobs.length} shard(s), ${opts.workers} worker(s))`);
    if (failed.length > 0) {
        console.error(`[qaap-parallel-mocha] ${failed.length} shard(s) failed: ${failed.map(job => `${job.pkg} ${job.index}/${job.total}`).join(', ')}`);
        process.exit(1);
    }
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main().catch(err => {
        console.error(`[qaap-parallel-mocha] ${err.stack || err.message}`);
        process.exit(1);
    });
}
