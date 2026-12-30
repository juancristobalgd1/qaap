// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import fs from 'node:fs';
import path from 'node:path';

/**
 * Namespace of the virtual module that resolves the emitted wasm URL. It is ESM on purpose:
 * `import.meta.url` is only valid in an ES module, and esbuild lazily wraps every module that uses
 * it, so a `module.exports` written in that same file has no `module` binding at runtime.
 */
const WASM_URL_NAMESPACE = 'qaap-onig-wasm-url';
/** Bare specifier the CommonJS wrapper requires to get the URL of the virtual module. */
const WASM_URL_SPECIFIER = 'qaap-onig-wasm-url';
/** Matches the vscode-oniguruma wasm asset that monaco-textmate loads with `require()`. */
const ONIG_WASM_FILTER = /[\\/]vscode-oniguruma[\\/]release[\\/]onig\.wasm$/;

/**
 * Creates the esbuild plugin that keeps `vscode-oniguruma/release/onig.wasm` out of the JS chunks.
 *
 * `vscode-oniguruma/release/onig.wasm` (462 KB binary / 631 KB base64) is fetched at runtime via
 * `fetch(onigasmPath, { method: 'GET' })` in `monaco-textmate-frontend-bindings.ts`. The default
 * `.wasm: 'dataurl'` loader inlines it as base64 inside a JS chunk. This plugin copies it as a
 * standalone static asset into `outDir` (already covered by `copy-frontend-static.mjs` gzip
 * compression) and makes `require()` of that path return its URL, resolved against the chunk that
 * contains the consumer, so base paths and subpath proxies keep working.
 *
 * The CommonJS wrapper must not contain `import.meta` or `export` (see `WASM_URL_NAMESPACE`).
 * @param {string} outDir directory the chunks are written to; the wasm is copied next to them
 * @returns {{ name: string, setup(build: import('esbuild').PluginBuild): void }} the esbuild plugin
 */
export function createExternalOnigWasmPlugin(outDir) {
    return {
        name: 'qaap-external-onig-wasm',
        setup(build) {
            build.onResolve({ filter: new RegExp(`^${WASM_URL_SPECIFIER}$`) }, () => ({
                path: WASM_URL_SPECIFIER,
                namespace: WASM_URL_NAMESPACE,
            }));
            build.onLoad({ filter: /.*/, namespace: WASM_URL_NAMESPACE }, () => ({
                contents: "export default new URL('./onig.wasm', import.meta.url).href;\n",
                loader: 'js',
            }));
            build.onLoad({ filter: ONIG_WASM_FILTER }, async args => {
                fs.mkdirSync(outDir, { recursive: true });
                const target = path.join(outDir, 'onig.wasm');
                const srcStat = await fs.promises.stat(args.path);
                let needsCopy = true;
                try {
                    const dstStat = await fs.promises.stat(target);
                    needsCopy = dstStat.size !== srcStat.size || dstStat.mtimeMs < srcStat.mtimeMs;
                } catch {
                    needsCopy = true;
                }
                if (needsCopy) {
                    await fs.promises.copyFile(args.path, target);
                }
                return {
                    contents: `module.exports = require('${WASM_URL_SPECIFIER}').default;\n`,
                    loader: 'js',
                };
            });
        },
    };
}
