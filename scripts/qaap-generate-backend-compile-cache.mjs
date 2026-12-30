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
 * script starts `lib/backend/main.js` in its own process (with the same flags as the image CMD and an isolated HOME),
 * waits until `/qaap/api/health` answers, then flushes the cache. The bundle's own banner enables the cache in this
 * process (see `esbuild.mjs`), so the cache is keyed exactly as at runtime: same Node binary, same file path.
 *
 * The result is root-owned and read-only (directories 0755, files 0644): the tenant and agent users can read it but not
 * change it. Node cannot write into it at runtime, so a missing or stale entry only costs boot time.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// This script lives in scripts/; the example app is examples/browser, whatever the working directory.
const browserRoot = path.resolve(import.meta.dirname, '..', 'examples', 'browser');
const entry = path.join(browserRoot, 'lib', 'backend', 'main.js');
const cacheDir = path.join(browserRoot, 'lib', 'compile-cache');
const ovsxConfig = path.resolve(browserRoot, '..', 'ovsx-router-config.json');
const timeoutMs = 180_000;

if (!fs.existsSync(entry)) {
    throw new Error(`The production backend is missing (${entry}); run the production build first.`);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-home-'));
const plugins = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-plugins-'));
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, 'config');
process.env.XDG_CACHE_HOME = path.join(home, 'cache');
process.env.XDG_DATA_HOME = path.join(home, 'data');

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
        const request = http.get({ host: '127.0.0.1', port, path: '/qaap/api/health', timeout: 1000 }, response => {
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

// The entry stub enables only an existing cache directory, so create it here (this script runs at build time only).
fs.rmSync(cacheDir, { recursive: true, force: true });
fs.mkdirSync(cacheDir, { recursive: true });
const port = await freePort();
process.argv =[process.execPath, entry, '--hostname=127.0.0.1', `--port=${port}`, '--no-cluster',
    `--plugins=local-dir:${plugins}`, `--ovsx-router-config=${ovsxConfig}`];
const require = createRequire(import.meta.url);
require(entry);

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
    throw new Error(`The backend did not answer /qaap/api/health within ${timeoutMs} ms (last status ${status}); no cache written.`);
}

require('node:module').flushCompileCache();
if (!fs.existsSync(cacheDir)) {
    throw new Error(`No compile cache was written to ${cacheDir}: the production banner did not enable it.`);
}
makeReadOnlyTree(cacheDir);
const files = [];
(function list(directory) {
    for (const entryName of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entryName.name);
        if (entryName.isDirectory()) {
            list(full);
        } else {
            files.push(full);
        }
    }
})(cacheDir);
const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
// Synchronous write: the backend's logger is asynchronous and `process.exit` below would drop a console.log.
fs.writeSync(1, `[qaap] backend compile cache: ${files.length} file(s), ${(bytes / 1048576).toFixed(1)} MiB in lib/compile-cache\n`);
fs.rmSync(home, { recursive: true, force: true });
fs.rmSync(plugins, { recursive: true, force: true });
// Exit explicitly: the backend keeps its servers and watchers open.
process.exit(0);
