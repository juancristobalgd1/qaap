// Tests for scripts/qaap-generate-backend-compile-cache.mjs with a fake production backend (no real bundle needed).
// Run: node --test scripts/qaap-generate-backend-compile-cache.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const generator = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'qaap-generate-backend-compile-cache.mjs');

/** A fake `examples/browser` whose `lib/backend/main.js` behaves as `mode` says. */
function fakeBrowserRoot(mode) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cache-test-'));
    const browser = path.join(root, 'examples', 'browser');
    fs.mkdirSync(path.join(browser, 'lib', 'backend'), { recursive: true });
    fs.writeFileSync(path.join(root, 'examples', 'ovsx-router-config.json'), '{}');
    if (mode !== 'missing') {
        fs.writeFileSync(path.join(browser, 'lib', 'backend', 'main.js'), `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const cacheDir = path.join(__dirname, '..', 'compile-cache');
const mode = ${JSON.stringify(mode)};
if (process.env.NODE_OPTIONS !== undefined) {
    // The cache folder is keyed on V8 flags: the generator must never start the backend with NODE_OPTIONS set.
    throw new Error('NODE_OPTIONS leaked into the cache build: ' + process.env.NODE_OPTIONS);
}
if (mode === 'ok') {
    // Like the entry stub: enable in this process, then write into the folder Node created for this Node.
    require('node:module').enableCompileCache(cacheDir);
    const folder = fs.readdirSync(cacheDir).find(name => name.startsWith('v'));
    fs.writeFileSync(path.join(cacheDir, folder, 'entry'), 'cache bytes');
    const port = Number(process.argv.find(arg => arg.startsWith('--port=')).slice('--port='.length));
    http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); }).listen(port, '127.0.0.1');
} else if (mode === 'wrong-key') {
    // Enables, then writes into a folder with other flags (a different cache key): the driver must refuse it.
    require('node:module').enableCompileCache(cacheDir);
    fs.mkdirSync(path.join(cacheDir, 'v22.0.0-x64-00000000-0'), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'v22.0.0-x64-00000000-0', 'entry'), 'cache bytes');
    const port = Number(process.argv.find(arg => arg.startsWith('--port=')).slice('--port='.length));
    http.createServer((req, res) => { res.statusCode = 200; res.end('ok'); }).listen(port, '127.0.0.1');
} else if (mode === 'hang') {
    // Blocks the event loop while loading: no health answer is ever possible, only the driver's kill can end it.
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'partial'), 'half');
    while (true) { /* hang */ }
} else if (mode === 'never-healthy' || mode === 'throws') {
    // A partial cache entry is left behind, then the backend never answers (timeout) or fails while loading.
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'partial'), 'half');
    if (mode === 'throws') {
        throw new Error('boom while loading');
    }
}
`);
    }
    return browser;
}

function generate(browser, env = {}) {
    return spawnSync(process.execPath, [generator], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, QAAP_BROWSER_ROOT: browser, QAAP_COMPILE_CACHE_TIMEOUT_MS: '3000', ...env },
    });
}

test('a healthy backend writes a read-only cache and exits 0', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('ok');
    const result = generate(browser);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /backend compile cache: 1 file\(s\)/);
    const folder = fs.readdirSync(path.join(browser, 'lib', 'compile-cache')).find(name => name.startsWith('v'));
    const file = path.join(browser, 'lib', 'compile-cache', folder, 'entry');
    assert.equal(fs.readFileSync(file, 'utf8'), 'cache bytes');
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o755);
});

test('a missing bundle prints one warning, writes nothing and still exits 0', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('missing');
    const result = generate(browser);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WARNING: backend compile cache not generated \(the production backend is missing/);
    assert.equal(fs.existsSync(path.join(browser, 'lib', 'compile-cache')), false);
});

test('a backend that never answers health removes the partial cache and exits 0', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('never-healthy');
    const result = generate(browser);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WARNING: backend compile cache not generated \(the backend did not answer/);
    assert.equal(fs.existsSync(path.join(browser, 'lib', 'compile-cache')), false, 'the partial cache must be removed');
});

test('a backend that throws while loading removes the partial cache and exits 0', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('throws');
    const result = generate(browser);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WARNING: backend compile cache not generated \(boom while loading\)/);
    assert.equal(fs.existsSync(path.join(browser, 'lib', 'compile-cache')), false);
});

test('a backend that blocks while loading is killed at the total timeout and the partial cache is removed', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('hang');
    const started = Date.now();
    const result = generate(browser, { QAAP_COMPILE_CACHE_TIMEOUT_MS: '2000' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /timed out after 2 s and the process group was killed/);
    assert.equal(fs.existsSync(path.join(browser, 'lib', 'compile-cache')), false, 'the partial cache must be removed');
    assert.ok(Date.now() - started < 30_000, 'the driver must not wait for the hung backend');
});

test('the worker never inherits the build environment (NODE_OPTIONS would change the cache folder key)', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('ok');
    const result = generate(browser, { NODE_OPTIONS: '--max_old_space_size=4096' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /backend compile cache: 1 file\(s\)/);
});

test('a cache built for another Node cache key is removed with a warning', { timeout: 120_000 }, () => {
    const browser = fakeBrowserRoot('wrong-key');
    const result = generate(browser);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /built for another Node cache key/);
    assert.equal(fs.existsSync(path.join(browser, 'lib', 'compile-cache')), false);
});
