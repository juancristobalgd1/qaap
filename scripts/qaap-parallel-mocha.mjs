#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Runs a workspace package's compiled Mocha spec suite across N isolated worker processes using
 * size-balanced LPT sharding with alphabetical execution order inside each shard.
 *
 * Why: `@theia/qaap-cloud-workspace` has 550+ spec files (~7,350 tests) that otherwise execute in
 * a single serial Mocha process (~5 min on Linux, ~12–15 min on Windows). Bin-packing specs into
 * N shards by file size (Longest Processing Time first) balances wall time across cores, while
 * sorting each shard's files alphabetically preserves the standard Mocha module load order. Each
 * worker runs with an isolated TMPDIR so concurrent specs never collide in temp files.
 *
 * Usage:
 *   node scripts/qaap-parallel-mocha.mjs --pkg packages/qaap-cloud-workspace --workers 3
 */
'use strict';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function parseArgs(argv) {
    const parsed = { pkg: '', workers: 2, reporter: 'dot' };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--pkg' && argv[i + 1]) {
            parsed.pkg = argv[++i];
        } else if (arg === '--workers' && argv[i + 1]) {
            parsed.workers = Number.parseInt(argv[++i], 10);
        } else if (arg === '--reporter' && argv[i + 1]) {
            parsed.reporter = argv[++i];
        }
    }
    if (!parsed.pkg) {
        throw new Error('Usage: qaap-parallel-mocha.mjs --pkg <package-dir> --workers <N>');
    }
    if (!Number.isInteger(parsed.workers) || parsed.workers < 1) {
        throw new Error(`Invalid --workers value: ${parsed.workers}`);
    }
    return parsed;
}

function runShard(mochaBin, configPath, pkgDir, extraRequires, reporter, files, shardId) {
    return new Promise(resolve => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `qaap-mocha-s${shardId}-`));
        const args = [mochaBin, '--config', configPath, '--reporter', reporter];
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

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const pkgDir = path.resolve(ROOT, opts.pkg);
    const libDir = path.join(pkgDir, 'lib');
    const mochaBin = path.join(ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js');
    const configPath = path.join(ROOT, 'configs', 'mocharc.yml');

    if (!fs.existsSync(mochaBin)) {
        console.error(`[qaap-parallel-mocha] Missing mocha binary at ${mochaBin}`);
        process.exit(2);
    }

    const entries = discoverSpecEntries(libDir);
    if (entries.length === 0) {
        console.log(`[qaap-parallel-mocha] No compiled spec files found in ${libDir}`);
        return;
    }

    const extraRequires = readPackageMochaRequires(pkgDir);
    const shards = buildShards(entries, opts.workers);
    const t0 = Date.now();
    console.log(`[qaap-parallel-mocha] ${opts.pkg}: ${entries.length} spec files across ${shards.length} balanced shards (${shards.map(s => s.length).join(', ')})`);

    const results = await Promise.all(
        shards.map((files, idx) => runShard(mochaBin, configPath, pkgDir, extraRequires, opts.reporter, files, idx + 1)),
    );

    let totalPassing = 0;
    let totalPending = 0;
    let totalFailing = 0;
    let failedShards = 0;

    for (const res of results) {
        const counts = extractCounts(`${res.stdout}\n${res.stderr}`);
        totalPassing += counts.passing;
        totalPending += counts.pending;
        totalFailing += counts.failing;
        const sec = (res.durationMs / 1000).toFixed(1);
        console.log(`[qaap-parallel-mocha] shard ${res.shardId}/${shards.length}: exit=${res.code}, ${counts.passing} passing, ${counts.pending} pending, ${counts.failing} failing (${sec}s, ${res.count} files)`);
        if (res.code !== 0) {
            failedShards++;
            if (res.stdout.trim()) {
                console.error(res.stdout);
            }
            if (res.stderr.trim()) {
                console.error(res.stderr);
            }
        }
    }

    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[qaap-parallel-mocha] ${opts.pkg}: ${totalPassing} passing, ${totalPending} pending, ${totalFailing} failing in ${elapsedSec}s (${shards.length} shards)`);
    if (failedShards > 0) {
        console.error(`[qaap-parallel-mocha] ${failedShards} shard(s) failed.`);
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
