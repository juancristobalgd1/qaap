#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Generates `lib/compile-cache`, the V8 compile cache of the production backend, at image build time. Only used when the
 * image is built with `QAAP_BACKEND_COMPILE_CACHE=1` (the bundle is off by default).
 *
 * Two processes. The driver (this file, default mode) starts a worker child in its own process group and enforces one
 * hard total timeout: on expiry it kills the whole group with SIGKILL, so a hang anywhere (the backend never listening,
 * a blocking module load) cannot stall the image build. The worker (`--worker`) loads `lib/backend/main.js` (the entry
 * stub written by `examples/browser/esbuild.mjs`), which enables `lib/compile-cache` before it loads the backend, waits for
 * `/qaap/api/health?probe=ready`, and flushes the cache (Node writes it only on a normal exit or flush).
 *
 * The bundle is optional, so a failure never fails the image build: the driver prints one warning, removes whatever it
 * wrote to `lib/compile-cache` and exits 0. The backend then boots without a cache, only slower.
 *
 * The result is root-owned and read-only (directories 0755, files 0644). Node cannot write into it at runtime, so a
 * missing or stale entry only costs boot time.
 *
 * Environment: `QAAP_BROWSER_ROOT` replaces `examples/browser` (tests); `QAAP_COMPILE_CACHE_TIMEOUT_MS` replaces the 180 s
 * total budget. The worker's HOME and temporary folders are removed when it finishes; the image build runs this step with
 * `--network=none` and tmpfs mounts for /tmp, /workspace and HOME (see the Dockerfile), so nothing else reaches the layer.
 */
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const browserRoot = process.env.QAAP_BROWSER_ROOT
    ? path.resolve(process.env.QAAP_BROWSER_ROOT)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'browser');
const entry = path.join(browserRoot, 'lib', 'backend', 'main.js');
const cacheDir = path.join(browserRoot, 'lib', 'compile-cache');
const ovsxConfig = path.resolve(browserRoot, '..', 'ovsx-router-config.json');
const totalTimeoutMs = Number(process.env.QAAP_COMPILE_CACHE_TIMEOUT_MS) || 180_000;

function removeCache() {
    fs.rmSync(cacheDir, { recursive: true, force: true });
}

/** One line on stderr. Synchronous, so it is written before the driver exits. */
function warn(reason) {
    fs.writeSync(2, `[qaap] WARNING: backend compile cache not generated (${reason}). The image is still built; the bundle boots without the cache, only slower.\n`);
}

function listFiles(directory) {
    const files = [];
    for (const entryName of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entryName.name);
        if (entryName.isDirectory()) {
            files.push(...listFiles(full));
        } else {
            files.push(full);
        }
    }
    return files;
}

function makeReadOnlyTree(directory) {
    for (const entryName of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entryName.name);
        if (entryName.isDirectory()) {
            makeReadOnlyTree(full);
            fs.chmodSync(full, 0o755);
        } else {
            fs.chmodSync(full, 0o644);
        }
    }
}

// ----- worker -----------------------------------------------------------------------------------------------------------

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

function healthStatus(port) {
    return new Promise(resolve => {
        const request = http.get({ host: '127.0.0.1', port, path: '/qaap/api/health?probe=ready', timeout: 1000 }, response => {
            response.resume();
            resolve(response.statusCode);
        });
        request.on('error', () => resolve(0));
        request.on('timeout', () => { request.destroy(); resolve(0); });
    });
}

async function runWorker() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-home-'));
    const plugins = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-plugins-'));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    process.env.XDG_CACHE_HOME = path.join(home, 'cache');
    process.env.XDG_DATA_HOME = path.join(home, 'data');
    process.env.QAAP_TENANT_CONFIG_ROOT = path.join(home, 'qaap');
    process.env.QAAP_SQLITE_STORE_PATH = path.join(home, 'qaap', 'tenant.sqlite');
    process.env.QAAP_REPOS_ROOT = path.join(home, 'repos');
    try {
        // The entry stub enables the cache only when its directory exists, so create it first.
        fs.mkdirSync(cacheDir, { recursive: true });
        const port = await freePort();
        process.argv = [process.execPath, entry, '--hostname=127.0.0.1', `--port=${port}`, '--no-cluster',
            `--plugins=local-dir:${plugins}`, `--ovsx-router-config=${ovsxConfig}`];
        createRequire(import.meta.url)(entry);
        const started = Date.now();
        let status = 0;
        // The worker gives up on health at 90 % of the budget, so a backend that never answers is reported as such; the
        // driver's total timeout is the safety net for everything else (a hang that blocks the event loop, for example).
        const healthBudgetMs = Math.max(1000, totalTimeoutMs * 0.9);
        while (Date.now() - started < healthBudgetMs) {
            status = await healthStatus(port);
            if (status === 200) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (status !== 200) {
            throw new Error(`the backend did not answer /qaap/api/health (last status ${status})`);
        }
        createRequire(import.meta.url)('node:module').flushCompileCache();
        if (listFiles(cacheDir).length === 0) {
            throw new Error('the backend answered but no cache file was written');
        }
    } finally {
        // process.exit does not run `finally`, so the temporary folders are removed before any exit below.
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(plugins, { recursive: true, force: true });
    }
    // The backend keeps servers and watchers open: exit explicitly once the cache is flushed and the folders are gone.
    process.exit(0);
}

// ----- driver -----------------------------------------------------------------------------------------------------------

/** The folder Node reads for a clean environment, computed by a Node process started the same way the worker is. */
function runtimeFolderName() {
    const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-key-'));
    try {
        const probe = spawnSync(process.execPath, ['-e',
            "const d = process.argv[1]; require('node:module').enableCompileCache(d); console.log(require('node:fs').readdirSync(d).find(n => n.startsWith('v')) || '')",
            probeDir], { env: { PATH: process.env.PATH ?? '', LANG: process.env.LANG ?? 'C.UTF-8' }, encoding: 'utf8', timeout: 60000 });
        return probe.stdout.trim();
    } finally {
        fs.rmSync(probeDir, { recursive: true, force: true });
    }
}

/** True when the built folder is the one a clean runtime Node reads (a folder built with other flags is never used). */
function builtFolderMatchesRuntime() {
    const expected = runtimeFolderName();
    return expected !== '' && listFiles(cacheDir).some(file => path.relative(cacheDir, file).split(path.sep)[0] === expected);
}

function runDriver() {
    removeCache();
    if (!fs.existsSync(entry)) {
        warn(`the production backend is missing: ${entry}`);
        process.exit(0);
    }
    // NODE_OPTIONS is removed for the worker. Node keys the cache folder on the V8 flags it was started with: the image
    // stage that builds this step sets `--max_old_space_size=4096`, which would give a folder the tenant never reads.
    // The tenant backend runs with none, or with `--disable-warning=UNDICI-EHPA` (same key), so none is the right key.
    // The worker starts from a clean environment (PATH and LANG only), like the runtime key does not depend on the build's variables.
    const workerEnv = { PATH: process.env.PATH ?? '', LANG: process.env.LANG ?? 'C.UTF-8',
        QAAP_BROWSER_ROOT: browserRoot, QAAP_COMPILE_CACHE_TIMEOUT_MS: String(totalTimeoutMs) };
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
        detached: true, // own process group, so the timeout kills the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
        env: workerEnv,
    });
    let stderr = '';
    child.stdout.on('data', chunk => { fs.writeSync(1, chunk); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {
            child.kill('SIGKILL');
        }
    }, totalTimeoutMs);
    child.on('exit', code => {
        clearTimeout(timer);
        // The whole group goes too, even when the worker itself exited: nothing it started may outlive the build step.
        try {
            process.kill(-child.pid, 'SIGKILL');
        } catch {
            // already gone
        }
        const lastLine = stderr.trim().split('\n').pop() ?? '';
        if (timedOut) {
            removeCache();
            warn(`timed out after ${Math.round(totalTimeoutMs / 1000)} s and the process group was killed`);
        } else if (code !== 0 || !fs.existsSync(cacheDir) || listFiles(cacheDir).length === 0) {
            removeCache();
            warn(lastLine || `the worker exited with code ${code}`);
        } else if (!builtFolderMatchesRuntime()) {
            removeCache();
            warn('the cache was built for another Node cache key than a clean run on this Node uses; it would never be read');
        } else {
            makeReadOnlyTree(cacheDir);
            const files = listFiles(cacheDir);
            const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
            fs.writeSync(1, `[qaap] backend compile cache: ${files.length} file(s), ${(bytes / 1048576).toFixed(1)} MiB in lib/compile-cache\n`);
        }
        // Exit 0 on purpose: a missing optional cache must not fail the image build.
        process.exit(0);
    });
}

if (process.argv.includes('--worker')) {
    runWorker().catch(error => {
        fs.writeSync(2, `${error.message}\n`);
        process.exit(1);
    });
} else {
    runDriver();
}
