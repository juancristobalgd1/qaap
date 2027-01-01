// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import esbuild from 'esbuild';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEnglishOnlyNlsMetadataPlugin } from './qaap-english-only-nls-plugin.mjs';
import { createExternalOnigWasmPlugin } from './qaap-onig-wasm-plugin.mjs';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const esbuildConfigPath = path.join(repoRoot, 'examples', 'browser', 'esbuild.mjs');

test('esbuild.mjs shims markdown-preview-handler highlight.js import to highlight.js/lib/core', () => {
    const source = fs.readFileSync(esbuildConfigPath, 'utf8');
    assert.match(
        source,
        /'markdown-preview-handler\|highlight\.js':\s*"const hljs = require\('highlight\.js\/lib\/core'\);\\n"/,
    );
});

test('no workspace package depends on date-fns (removed in Theia 1.78)', () => {
    const packagesDir = path.join(repoRoot, 'packages');
    const dependents = [];
    for (const dir of fs.readdirSync(packagesDir)) {
        const manifest = path.join(packagesDir, dir, 'package.json');
        if (!fs.existsSync(manifest)) {
            continue;
        }
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (pkg.dependencies?.['date-fns'] || pkg.peerDependencies?.['date-fns']) {
            dependents.push(pkg.name);
        }
    }
    assert.deepEqual(dependents, []);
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

/** Core's compiled `nls.js` and the metadata it imports from `lib` (the path the browser bundle resolves). */
const coreNlsPath = path.join(repoRoot, 'packages', 'core', 'lib', 'common', 'nls.js');
/** The stub filter as it was before Theia 1.78: it matched only the source path, so `lib` shipped in full. */
const sourceOnlyMetadataFilter = /[\\/]packages[\\/]core[\\/]src[\\/]common[\\/]i18n[\\/]nls\.metadata\.json$/;
const englishOnlyGuardMessage = /\[qaap\] English-only build ships the full nls\.metadata\.json/;

/** Bundles `entryText` as an ESM browser module with the English-only plugin and returns the output path. */
// eslint-disable-next-line @theia/explicit-return-type -- JavaScript has no return type syntax; the JSDoc above documents it.
async function bundleEnglishOnly(entryText, outDir, pluginOptions, buildOptions = {}) {
    const entry = path.join(outDir, 'entry.mjs');
    const outfile = path.join(outDir, 'bundle.mjs');
    fs.writeFileSync(entry, entryText);
    await esbuild.build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        metafile: true,
        logLevel: 'silent',
        plugins: [createEnglishOnlyNlsMetadataPlugin(pluginOptions)],
        ...buildOptions,
    });
    return outfile;
}

test('English-only NLS: localizeByDefault keeps the formatted English text, replacements win, and no metadata is bundled', async () => {
    assert.ok(fs.existsSync(coreNlsPath), 'packages/core must be compiled first (npx tsc -b packages/core)');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-english-nls-'));
    try {
        const outfile = await bundleEnglishOnly(`import { nls } from ${JSON.stringify(coreNlsPath)};
export const plain = () => nls.localizeByDefault('Hello {0}', 'World');
export const replaced = () => nls.localizeByDefault('Save {0}', 'file');
export const setLocalization = value => { nls.localization = value; };
`, outDir, { isLocalizationEnabled: () => false });
        // The real metadata is about 3 MB; with the stub the whole bundle stays small.
        assert.ok(fs.statSync(outfile).size < 256 * 1024, `bundle is ${fs.statSync(outfile).size} bytes`);

        const mod = await import(pathToFileURL(outfile).href);
        assert.equal(mod.plain(), 'Hello World');
        mod.setLocalization({ replacements: { 'Save {0}': 'Guardar {0}' } });
        assert.equal(mod.replaced(), 'Guardar file');
        assert.equal(mod.plain(), 'Hello World');
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('English-only NLS guard fails the build when the real nls.metadata.json reaches the output', async () => {
    assert.ok(fs.existsSync(coreNlsPath), 'packages/core must be compiled first (npx tsc -b packages/core)');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-english-nls-'));
    try {
        await assert.rejects(
            bundleEnglishOnly(`import { nls } from ${JSON.stringify(coreNlsPath)};\nexport const plain = () => nls.localizeByDefault('Hello');\n`,
                outDir, { isLocalizationEnabled: () => false, metadataFilter: sourceOnlyMetadataFilter }),
            error => englishOnlyGuardMessage.test(error.message),
        );
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('English-only NLS guard stays quiet for a build that never loads core nls.js', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-english-nls-'));
    try {
        const outfile = await bundleEnglishOnly('export const value = 1;\n', outDir,
            { isLocalizationEnabled: () => false, metadataFilter: sourceOnlyMetadataFilter });
        assert.ok(fs.existsSync(outfile));
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('English-only NLS plugin does nothing while localization is enabled', async () => {
    assert.ok(fs.existsSync(coreNlsPath), 'packages/core must be compiled first (npx tsc -b packages/core)');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-english-nls-'));
    try {
        const outfile = await bundleEnglishOnly(`import { nls } from ${JSON.stringify(coreNlsPath)};\nexport const plain = () => nls.localizeByDefault('Hello');\n`,
            outDir, { isLocalizationEnabled: () => true, metadataFilter: sourceOnlyMetadataFilter });
        assert.ok(fs.statSync(outfile).size > 1024 * 1024, 'the full metadata ships when localization is enabled');
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});

test('English-only NLS guard needs metafile to see the output', async () => {
    assert.ok(fs.existsSync(coreNlsPath), 'packages/core must be compiled first (npx tsc -b packages/core)');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-english-nls-'));
    try {
        await assert.rejects(
            bundleEnglishOnly(`import { nls } from ${JSON.stringify(coreNlsPath)};\nexport const plain = () => nls.localizeByDefault('Hello');\n`,
                outDir, { isLocalizationEnabled: () => false }, { metafile: false }),
            error => /needs metafile: true/.test(error.message),
        );
    } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
    }
});
