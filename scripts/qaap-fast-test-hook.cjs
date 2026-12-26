// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Mocha `--require` hook used by `scripts/qaap-fast-test.mjs`.
 *
 * When `packages/<pkg>/lib/x.js` is loaded and `src/x.ts(x)` is not what it was built from (or `lib/x.js` does
 * not exist yet), the source is transpiled in memory and run instead. Nothing is written to `lib/`: `tsc -b` skips the emit
 * when a source is reverted to the content it already built, so a file written here could stay stale forever.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const LIB_JS_RE = /^(.*[\\/](?:packages|dev-packages)[\\/][^\\/]+)[\\/]lib[\\/](.+)\.js$/;

/** The TypeScript source of a compiled workspace file, or undefined for any other file. */
function sourceOf(libFile) {
    const match = LIB_JS_RE.exec(libFile);
    if (!match || libFile.includes(`${path.sep}node_modules${path.sep}`)) {
        return undefined;
    }
    return ['.ts', '.tsx'].map(ext => path.join(match[1], 'src', match[2] + ext)).find(file => fs.existsSync(file));
}

/** Source hashes of the last `tsc -b` by absolute path, from the package's `tsconfig.tsbuildinfo`; undefined without one. */
const builtHashes = new Map();
function readBuiltHashes(pkgDir) {
    if (!builtHashes.has(pkgDir)) {
        let hashes;
        try {
            const info = JSON.parse(fs.readFileSync(path.join(pkgDir, 'tsconfig.tsbuildinfo'), 'utf8'));
            hashes = new Map(info.fileNames.map((name, index) => [path.resolve(pkgDir, name), info.fileInfos[index].version ?? info.fileInfos[index]]));
        } catch {
            hashes = undefined;
        }
        builtHashes.set(pkgDir, hashes);
    }
    return builtHashes.get(pkgDir);
}

/**
 * Whether `lib` was built from other content. Compared by hash because a checkout or a copied worktree changes
 * the dates of files that are up to date; without build info the dates are all there is.
 */
function isStale(libFile, sourceFile) {
    const lib = fs.statSync(libFile, { throwIfNoEntry: false });
    if (!lib) {
        return true;
    }
    const built = readBuiltHashes(LIB_JS_RE.exec(libFile)[1])?.get(sourceFile);
    if (!built) {
        return fs.statSync(sourceFile).mtimeMs > lib.mtimeMs;
    }
    const text = fs.readFileSync(sourceFile, 'utf8').replace(/^\uFEFF/, '');
    return crypto.createHash('sha256').update(text).digest('hex') !== built;
}

/**
 * Values of `const enum` members that upstream packages declare and erase: `tsc` inlines them, a per-file emit
 * cannot. The previous build of the same file records them as `value /* FileOperationResult.MEMBER *\/`.
 * A member the previous build did not use fails with a TypeError; compile that package with `tsc -b` then.
 */
function inlineConstEnums(output, libFile) {
    if (!libFile || !fs.existsSync(libFile)) {
        return output;
    }
    let result = output;
    for (const [, value, name] of fs.readFileSync(libFile, 'utf8').matchAll(/(-?\d+|"[^"\n]*") \/\* (\w+\.\w+) \*\//g)) {
        result = result.replace(new RegExp(`\\b\\w+_\\d+\\.${name.replace('.', '\\.')}\\b`, 'g'), () => value);
    }
    return result;
}

let compiler;
function transpile(sourceFile, libFile) {
    if (!compiler) {
        const ts = require('typescript');
        const configPath = path.resolve(__dirname, '..', 'configs', 'base.tsconfig.json');
        const { options } = ts.convertCompilerOptionsFromJson(ts.readConfigFile(configPath, ts.sys.readFile).config.compilerOptions, path.dirname(configPath));
        // Per-file emit: declarations need the type checker, and the map must travel inside the module.
        compiler = { ts, options: { ...options, declaration: false, declarationMap: false, sourceMap: false, inlineSourceMap: true } };
    }
    const { ts, options } = compiler;
    const result = ts.transpileModule(fs.readFileSync(sourceFile, 'utf8'), { fileName: sourceFile, compilerOptions: options, reportDiagnostics: true });
    const errors = (result.diagnostics ?? []).filter(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error);
    if (errors.length > 0) {
        throw new SyntaxError(ts.formatDiagnostics(errors, { getCanonicalFileName: f => f, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n' }));
    }
    return inlineConstEnums(result.outputText, libFile);
}

/** Installs the hook and returns a function that removes it. */
function install() {
    const stats = { transpiled: 0 };
    const originalLoad = Module._extensions['.js'];
    const originalResolve = Module._resolveFilename;
    Module._extensions['.js'] = function (module, filename) {
        const source = sourceOf(filename);
        if (source && isStale(filename, source)) {
            stats.transpiled++;
            module._compile(transpile(source, filename), filename);
            return;
        }
        originalLoad(module, filename);
    };
    // A brand-new source has no lib file yet, so normal resolution fails: point it at the path tsc will use.
    Module._resolveFilename = function (request, parent, ...rest) {
        try {
            return originalResolve.call(this, request, parent, ...rest);
        } catch (error) {
            const candidate = libCandidate(request, parent, originalResolve);
            if (candidate) {
                return candidate;
            }
            throw error;
        }
    };
    return {
        stats,
        uninstall: () => {
            Module._extensions['.js'] = originalLoad;
            Module._resolveFilename = originalResolve;
        },
    };
}

function libCandidate(request, parent, resolve) {
    let base;
    if (path.isAbsolute(request)) {
        base = request;
    } else if (request.startsWith('.') && parent?.filename) {
        base = path.resolve(path.dirname(parent.filename), request);
    } else {
        const match = /^(@theia\/[^/]+)\/(lib\/.+)$/.exec(request);
        if (!match) {
            return undefined;
        }
        try {
            base = path.join(path.dirname(resolve.call(Module, `${match[1]}/package.json`, parent)), match[2]);
        } catch {
            return undefined;
        }
    }
    return [base.endsWith('.js') ? base : `${base}.js`, path.join(base, 'index.js')].find(file => sourceOf(file));
}

module.exports = { install, sourceOf, isStale, transpile };

if (process.env.QAAP_FAST_TEST_HOOK === '1') {
    // Only this process: specs that spawn Node must see the environment they would see under `npm test`.
    delete process.env.QAAP_FAST_TEST_HOOK;
    const { stats } = install();
    process.on('exit', () => console.log(`[qaap-fast-test] ${stats.transpiled} edited file(s) transpiled in memory, no type check.`));
}
