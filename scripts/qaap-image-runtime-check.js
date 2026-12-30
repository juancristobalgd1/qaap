// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Run only in the throwaway smoke container. These paths disappear with its removal.
assert.equal(process.env.QAAP_IMAGE_SMOKE, '1');
assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0);
// Compilation cannot detect a native terminal binary built for the wrong Node ABI.
require(require.resolve('node-pty', { paths: ['/app/packages/process'] }));
// The bundled backend (lib/backend/main.js, built by the Dockerfile's build:production) does not load natives from
// node_modules. node-pty's loadNativeModule tries `../prebuilds/<platform>-<arch>/pty.node` relative to lib/backend,
// and the bundle's ripgrep path is `lib/backend/native/rg`. Prove both exist and work there, not only the unbundled copy.
const bundleBackend = '/app/examples/browser/lib/backend';
assert.ok(fs.existsSync(path.join(bundleBackend, 'main.js')),
    `The bundled backend is missing (${path.join(bundleBackend, 'main.js')}): the image build (npm run build:production) did not produce it.`);
const bundlePty = path.resolve(bundleBackend, '..', 'prebuilds', 'linux-x64', 'pty.node');
assert.ok(fs.existsSync(bundlePty),
    `The bundled node-pty binary is missing (${bundlePty}): terminals in the bundle cannot start. A partial or stale bundle build.`);
try {
    require(bundlePty);
} catch (error) {
    throw new Error(`The bundled node-pty binary does not load (${bundlePty}): ${error.message}`);
}
const bundleRg = path.join(bundleBackend, 'native', 'rg');
assert.ok(fs.existsSync(bundleRg), `The bundled ripgrep is missing (${bundleRg}): file search in the bundle cannot run.`);
try {
    fs.accessSync(bundleRg, fs.constants.X_OK);
} catch {
    throw new Error(`The bundled ripgrep is not executable (${bundleRg}): the tenant user cannot run file search.`);
}
const bundleRgVersion = spawnSync(bundleRg, ['--version'], { encoding: 'utf8', timeout: 10000 });
assert.equal(bundleRgVersion.status, 0, `The bundled ripgrep does not run (${bundleRg}): ${bundleRgVersion.stderr || bundleRgVersion.error}`);
console.log('PASS: bundled backend natives load from lib/prebuilds and lib/backend/native (pty.node, rg)');
// Report only, never a failure: the V8 compile cache is an optional speed-up. Root-owned and not writable by others is
// what keeps the tenant and agent users from changing code that Node would load from it.
(function reportCompileCache() {
    const cacheRoot = path.join(path.dirname(bundleBackend), 'compile-cache');
    if (!fs.existsSync(cacheRoot)) {
        console.log('INFO: backend compile cache absent (lib/compile-cache); the bundle boots without it');
        return;
    }
    const files = [];
    (function list(directory) {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                list(file);
            } else {
                files.push(file);
            }
        }
    })(cacheRoot);
    const bytes = files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    const notOwnedByRoot = [cacheRoot, ...files].filter(file => fs.statSync(file).uid !== 0);
    const writableByOthers = [cacheRoot, ...files].filter(file => (fs.statSync(file).mode & 0o022) !== 0);
    // Node keys the folder on its binary and V8 flags: a folder built with other flags is never read (a silent slowdown).
    const probe = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'qaap-cache-key-'));
    require('node:module').enableCompileCache(probe);
    const runtimeFolder = fs.readdirSync(probe).filter(name => name.startsWith('v'))[0];
    const builtFolders = fs.readdirSync(cacheRoot).filter(name => name.startsWith('v'));
    console.log(`INFO: backend compile cache folder ${builtFolders.join(', ') || '(none)'} matches this Node (${runtimeFolder}): `
        + (builtFolders.includes(runtimeFolder) ? 'yes' : 'NO'));
    fs.rmSync(probe, { recursive: true, force: true });
    console.log(`INFO: backend compile cache present: ${files.length} file(s), ${(bytes / 1048576).toFixed(1)} MiB; `
        + `root-owned: ${notOwnedByRoot.length === 0 ? 'yes' : `NO (${notOwnedByRoot.length} entries)`}; `
        + `not writable by group/others: ${writableByOthers.length === 0 ? 'yes' : `NO (${writableByOthers.length} entries)`}`);
})();
const requiredHarnesses = ['qaiq', 'openclaude', 'codex', 'claude', 'copilot', 'opencode', 'antigravity'];
for (const harness of requiredHarnesses) {
    const result = spawnSync('sh', ['-lc', `command -v ${harness}`], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, `Required Qaap harness is missing from the runtime image: ${harness}`);
}
const copilotVersion = spawnSync('copilot', ['--version'], { encoding: 'utf8', timeout: 10000 });
assert.equal(copilotVersion.status, 0, 'The Copilot CLI must report its version: ' + copilotVersion.stderr);
console.log('PASS: bundled coding-agent harnesses: ' + requiredHarnesses.join(', '));
const python = spawnSync('python3', ['-c', 'import tarfile; assert hasattr(tarfile, "data_filter")'], { encoding: 'utf8', timeout: 10000 });
assert.equal(python.status, 0, 'The image must support safe backup restore filtering: ' + python.stderr);
const root = fs.mkdtempSync('/tmp/qaap-image-smoke-');
fs.chmodSync(root, 0o711);
for (const uid of [20000, 20001]) {
    const dir = path.join(root, String(uid));
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.chownSync(dir, uid, uid);
}
for (const [uid, other] of [[20000, 20001], [20001, 20000]]) {
    const own = path.join(root, String(uid), 'owned.txt');
    const peer = path.join(root, String(other), 'forbidden.txt');
    const result = spawnSync('setpriv', ['--reuid', String(uid), '--regid', String(uid), '--clear-groups',
        process.execPath, '-e', `
const fs = require('node:fs'), assert = require('node:assert/strict');
assert.equal(process.getuid(), Number(process.argv[3]));
fs.writeFileSync(process.argv[1], 'owned');
assert.equal(fs.readFileSync(process.argv[1], 'utf8'), 'owned');
assert.throws(() => fs.writeFileSync(process.argv[2], 'escape'), { code: 'EACCES' });
assert.throws(() => fs.readFileSync(process.argv[2]), { code: 'EACCES' });
assert.throws(() => fs.readdirSync('/root'), { code: 'EACCES' });
`, own, peer, String(uid)], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
}
const shell = process.env.THEIA_SHELL || process.env.SHELL;
assert.ok(shell, 'Terminal shell must be configured');
const probe = spawnSync(shell, ['-c', 'printf QAAP_TERMINAL_OK'], { encoding: 'utf8', timeout: 10000 });
assert.equal(probe.status, 0, probe.stderr);
assert.equal(probe.stdout, 'QAAP_TERMINAL_OK');
console.log('PASS: runtime shell and bidirectional OS uid boundaries (primitive smoke check)');

// Exercise the real migration copier with tenant-owned files inside this throwaway container.
const { copyState } = require('/app/scripts/qaap-runtime-state-copy.js');
const migrationSource = path.join(root, '20000');
const migrationTarget = path.join(root, 'copied-state');
fs.mkdirSync(migrationTarget);
fs.symlinkSync('owned.txt', path.join(migrationSource, 'link'));
fs.lchownSync(path.join(migrationSource, 'link'), 20000, 20000);
copyState(migrationSource, migrationTarget).then(() => {
    console.log('PASS: migration retains tenant data, numeric ownership, permissions and links');
}).catch(error => {
    console.error('Migration copy smoke failed:', error.message);
    process.exitCode = 1;
});
