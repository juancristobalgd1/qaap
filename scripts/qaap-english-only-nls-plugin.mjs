// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// JavaScript cannot carry the return types that `@theia/explicit-return-type` asks for; the JSDoc documents them.
/* eslint-disable @theia/explicit-return-type */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Identity of `nls.metadata.json`, used by the guard whatever the stub filter is. Core's `nls.ts` imports the
 * source path and, since Theia 1.78, the compiled `lib/common/nls.js` imports the lib path, which the browser
 * bundle resolves. `(?:^|...)` because metafile keys are relative to the working directory (`packages/...`).
 */
const NLS_METADATA_PATH = /(?:^|[\\/])packages[\\/]core[\\/](?:src|lib)[\\/]common[\\/]i18n[\\/]nls\.metadata\.json$/;
/** Paths the plugin stubs by default: every path that is the metadata file. */
const DEFAULT_METADATA_FILTER = NLS_METADATA_PATH;
const NLS_JS_PATH = /[\\/]packages[\\/]core[\\/]lib[\\/]common[\\/]nls\.js$/;
/** The stub is a few dozen bytes in the output; the real metadata is about 3 MB. */
const LEAK_THRESHOLD_BYTES = 4096;
const EMPTY_NLS_METADATA = '{"keys":{},"messages":{}}';

/**
 * English-only NLS metadata optimization (launch audit L1).
 * When localization is disabled (only `'en'` ships), no VS Code language pack translation is ever loaded, yet
 * `nls.js` bundles the 1.8 MB+ `nls.metadata.json` and builds a map from it synchronously during boot.
 * The plugin replaces the metadata with an empty object and makes `localizeByDefault` return the formatted English
 * default (after `nls.localization.replacements`) without calling `getDefaultKey`.
 *
 * Guard: when the real metadata still reaches the output (the path above stopped matching, or a new import
 * appeared), the build fails with a `[qaap]` error, in watch mode too. It reads esbuild's metafile, so the build
 * needs `metafile: true`. A build that never loads core's `nls.metadata.json` has no such input and is not affected.
 *
 * @param {object} options
 * @param {() => boolean} options.isLocalizationEnabled when it returns `true` the plugin does nothing and the full metadata ships.
 * @param {RegExp} [options.metadataFilter] the paths to stub. Only the tests pass another value, to reproduce the old bug.
 */
export function createEnglishOnlyNlsMetadataPlugin(options) {
    const metadataFilter = options.metadataFilter ?? DEFAULT_METADATA_FILTER;
    return {
        name: 'qaap-english-only-nls-metadata',
        setup(build) {
            if (options.isLocalizationEnabled()) {
                return;
            }
            if (!build.initialOptions.metafile) {
                throw new Error('[qaap] the English-only NLS guard needs metafile: true to detect a leaked nls.metadata.json');
            }
            build.onLoad({ filter: metadataFilter }, () => ({
                contents: EMPTY_NLS_METADATA,
                loader: 'json',
            }));
            build.onLoad({ filter: NLS_JS_PATH }, async args => {
                const source = await fs.promises.readFile(args.path, 'utf8');
                const target = 'if (nls.localization) {\n            const key = getDefaultKey(defaultValue);';
                const normalized = source.replace(/\r\n/g, '\n');
                if (!normalized.includes(target)) {
                    return { errors: [{ text: `[qaap] expected localizeByDefault pattern not found in ${args.path}` }] };
                }
                const localizationImport = normalized.match(/\bimport\s*\{\s*Localization(?:\s+as\s+([\w$]+))?\s*\}\s*from\s*['"]\.\/i18n\/localization\.js['"]/);
                if (!localizationImport) {
                    return { errors: [{ text: `[qaap] expected ESM Localization import in ${args.path}` }] };
                }
                const localizationName = localizationImport[1] || 'Localization';
                const replacement = [
                    'if (nls.localization) {',
                    '            const replacement = nls.localization.replacements?.[defaultValue];',
                    "            if (typeof replacement === 'string') {",
                    `                return ${localizationName}.format(replacement, args);`,
                    '            }',
                    '            if (!nls.localization.languagePack) {',
                    `                return ${localizationName}.format(defaultValue, args);`,
                    '            }',
                    '            const key = getDefaultKey(defaultValue);',
                ].join('\n');
                const contents = normalized.replace(target, replacement) + theiaExposeSuffix('@theia/core/lib/common/nls');
                return { contents, loader: 'js', resolveDir: path.dirname(args.path) };
            });
            build.onEnd(result => {
                if (!result.metafile) {
                    return;
                }
                // `bytesInOutput` is only reported per output chunk, not on the `inputs` entries.
                const leaked = Object.values(result.metafile.outputs).flatMap(output => Object.entries(output.inputs ?? {})
                    .filter(([input, meta]) => NLS_METADATA_PATH.test(input) && meta.bytesInOutput > LEAK_THRESHOLD_BYTES)
                    .map(([input, meta]) => `${input} (${meta.bytesInOutput} bytes)`));
                // esbuild only fails a build when onEnd throws: an error pushed into `result.errors` is not fatal.
                if (leaked.length > 0) {
                    throw new Error(`[qaap] English-only build ships the full nls.metadata.json: ${leaked.join(', ')}. ` +
                        'Its path no longer matches the stub filter in scripts/qaap-english-only-nls-plugin.mjs.');
                }
            });
        },
    };
}

function theiaExposeSuffix(moduleName) {
    return `\n;(globalThis['theia'] = globalThis['theia'] || {})['${moduleName}'] = (typeof module === 'object' && module.exports) || this;\n`;
}
