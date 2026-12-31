// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import esbuild from 'esbuild';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createExternalOnigWasmPlugin } from './qaap-onig-wasm-plugin.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const esbuildConfigPath = path.join(repoRoot, 'examples', 'browser', 'esbuild.mjs');
const require = createRequire(import.meta.url);

test('esbuild.mjs shims token-usage-configuration-widget date-fns import to formatDistanceToNow subpath', () => {
    const source = fs.readFileSync(esbuildConfigPath, 'utf8');
    assert.match(
        source,
        /'token-usage-configuration-widget\|date-fns':\s*"module\.exports = \{ formatDistanceToNow: require\('date-fns\/formatDistanceToNow'\)\.formatDistanceToNow \};"/,
    );
});

test('date-fns/formatDistanceToNow subpath matches date-fns barrel output', () => {
    const { formatDistanceToNow: barrelFn } = require('date-fns');
    const { formatDistanceToNow: shimFn } = require('date-fns/formatDistanceToNow');
    const now = Date.now();
    const samples = [
        new Date(now - 5_000),
        new Date(now - 120_000),
        new Date(now - 3_600_000 * 3),
        new Date(now - 86_400_000 * 5),
        new Date(now + 120_000),
    ];
    for (const date of samples) {
        assert.equal(shimFn(date, { addSuffix: true }), barrelFn(date, { addSuffix: true }));
        assert.equal(shimFn(date), barrelFn(date));
    }
});

/**
 * A bundled CommonJS module whose body is wrapped in an ESM lazy-init function (`"path"() { ... }`) and
 * assigns `module.exports` has no `module` binding at runtime: the bundle throws "module is not defined".
 * The wrapper for a CommonJS module takes `(exports, module)`, so the no-argument form is the bug.
 */
const esmWrappedModuleExportsPattern = /\(\)\s*\{\s*(?:init_\w+\(\);\s*)?module\.exports\s*=/;

test('require() of vscode-oniguruma/release/onig.wasm returns its URL when bundled by the real plugin', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-onig-wasm-'));
    try {
        const entry = path.join(outDir, 'consumer.cjs');
        const bundle = path.join(outDir, 'consumer.mjs');
        fs.writeFileSync(entry, "module.exports = { onigPath: require('vscode-oniguruma/release/onig.wasm') };\n");
        await esbuild.build({
            entryPoints: [entry],
            outfile: bundle,
            bundle: true,
            format: 'esm',
            platform: 'browser',
            target: 'es2022',
            nodePaths: [path.join(repoRoot, 'node_modules')],
            plugins: [createExternalOnigWasmPlugin(outDir)],
            logLevel: 'silent',
        });
        const bundleText = fs.readFileSync(bundle, 'utf8');
        // The wasm must be a separate file, not inlined as base64 ("\0asm" is "AGFzbQ" in base64).
        assert.ok(!bundleText.includes('AGFzbQ'), 'onig.wasm must not be inlined into the JS bundle');
        assert.doesNotMatch(bundleText, esmWrappedModuleExportsPattern);

        // Executing the emitted module is the real check: the old wrapper threw "module is not defined" here.
        const { default: consumer } = await import(pathToFileURL(bundle).href);
        assert.equal(typeof consumer.onigPath, 'string');
        const resolved = new URL(consumer.onigPath);
        assert.equal(resolved.protocol, 'file:');
        assert.equal(path.basename(resolved.pathname), 'onig.wasm');
        // realpath: on macOS the temp dir is /var, which resolves to /private/var in the file URL.
        assert.equal(path.dirname(fileURLToPath(resolved)), fs.realpathSync(outDir));
        assert.ok(fs.existsSync(path.join(outDir, 'onig.wasm')), 'the wasm is copied next to the chunks');
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('the emitted frontend chunks do not assign module.exports inside an ESM-wrapped module', t => {
    // lib/ is a build output (gitignored). The esbuild metafile lists the chunks of the current build;
    // older chunks left in lib/frontend are not served. CI sets QAAP_REQUIRE_FRONTEND_BUILD=1 after the
    // browser build, so a missing metafile fails there instead of skipping. QAAP_FRONTEND_METAFILE overrides the path.
    const browserDir = path.join(repoRoot, 'examples', 'browser');
    const metafilePath = process.env.QAAP_FRONTEND_METAFILE || path.join(browserDir, 'lib', '.qaap-frontend-metafile.json');
    if (!fs.existsSync(metafilePath)) {
        if (process.env.QAAP_REQUIRE_FRONTEND_BUILD === '1') {
            assert.fail(`QAAP_REQUIRE_FRONTEND_BUILD=1 but no frontend metafile at ${metafilePath}: run the browser build first`);
        }
        t.skip(`no frontend metafile at ${metafilePath}; run npm run build:browser to check the emitted chunks`);
        return;
    }
    const outputs = Object.keys(JSON.parse(fs.readFileSync(metafilePath, 'utf8')).outputs)
        .filter(output => output.endsWith('.js') && output.startsWith('lib/frontend/'));
    assert.ok(outputs.length > 0, 'the metafile lists frontend chunks');
    const offenders = outputs.filter(output => esmWrappedModuleExportsPattern.test(fs.readFileSync(path.join(browserDir, output), 'utf8')));
    assert.deepEqual(offenders, []);
});
