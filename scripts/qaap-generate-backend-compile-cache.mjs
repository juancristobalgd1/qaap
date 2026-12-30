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
 * Generates `lib/compile-cache`, the V8 compile cache of the production backend, at image build time.
 *
 * The cache is written only on a normal exit or by `flushCompileCache()` in the process that loaded the modules, so this
 * script loads `lib/backend/main.js` in its own process (the entry stub, written by `examples/browser/esbuild.mjs`). The
 * stub enables `lib/compile-cache` before it loads the backend (`main-app.js`), so the cache is keyed exactly as at runtime:
 * same Node binary, same file path. The script waits until `/qaap/api/health?probe=ready` answers, then flushes the cache.
 *
 * The bundle is optional in production, so a failure here never fails the image build: the script prints one warning,
 * removes whatever it wrote to `lib/compile-cache` and exits 0. The backend then boots without a cache, only slower.
 *
 * The result is root-owned and read-only (directories 0755, files 0644): the tenant and agent users can read it but not
 * change it. Node cannot write into it at runtime, so a missing or stale entry only costs boot time.
 *
 * Environment (for tests): `QAAP_BROWSER_ROOT` replaces `examples/browser`; `QAAP_COMPILE_CACHE_TIMEOUT_MS` replaces 180 s.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// This script lives in scripts/; the example app is examples/browser, whatever the working directory.
const browserRoot = process.env.QAAP_BROWSER_ROOT
    ? path.resolve(process.env.QAAP_BROWSER_ROOT)
    : path.resolve(import.meta.dirname, '..', 'examples', 'browser');
const entry = path.join(browserRoot, 'lib', 'backend', 'main.js');
const cacheDir = path.join(browserRoot, 'lib', 'compile-cache');
const ovsxConfig = path.resolve(browserRoot, '..', 'ovsx-router-config.json');
const timeoutMs = Number(process.env.QAAP_COMPILE_CACHE_TIMEOUT_MS) || 180_000;

/** One line on stderr. Synchronous: the backend's logger is asynchronous and `process.exit` would drop it. */
function warn(reason) {
    fs.writeSync(2, `[qaap] WARNING: backend compile cache not generated (${reason}). The image is still built; the bundle boots without the cache, only slower.\n`);
}

function removeCache() {
    fs.rmSync(cacheDir, { recursive: true, force: true });
}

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

async function generate() {
    if (!fs.existsSync(entry)) {
        throw new Error(`the production backend is missing: ${entry}`);
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-home-'));
    const plugins = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-plugins-'));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, 'config');
    process.env.XDG_CACHE_HOME = path.join(home, 'cache');
    process.env.XDG_DATA_HOME = path.join(home, 'data');
    try {
        removeCache();
        // The entry stub enables the cache only when its directory exists, so create it first.
        fs.mkdirSync(cacheDir, { recursive: true });
        const port = await freePort();
        process.argv = [process.execPath, entry, '--hostname=127.0.0.1', `--port=${port}`, '--no-cluster',
            `--plugins=local-dir:${plugins}`, `--ovsx-router-config=${ovsxConfig}`];
        createRequire(import.meta.url)(entry);

        const started = Date.now();
        let status = 0;
        while (Date.now() - started < timeoutMs) {
            status = await healthStatus(port);
            if (status === 200) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        if (status !== 200) {
            throw new Error(`the backend did not answer /qaap/api/health within ${timeoutMs} ms (last status ${status})`);
        }
        createRequire(import.meta.url)('node:module').flushCompileCache();
        const files = listFiles(cacheDir);
        if (files.length === 0) {
            throw new Error('the backend answered but no cache file was written');
        }
        makeReadOnlyTree(cacheDir);
        const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
        fs.writeSync(1, `[qaap] backend compile cache: ${files.length} file(s), ${(bytes / 1048576).toFixed(1)} MiB in lib/compile-cache\n`);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(plugins, { recursive: true, force: true });
    }
}

generate().then(
    () => process.exit(0),
    error => {
        removeCache();
        warn(error.message);
        // Exit 0 on purpose: a missing optional cache must not fail the image build.
        process.exit(0);
    },
);
