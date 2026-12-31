#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Runs the specs an edit affects without waiting for `tsc -b`: edited sources are transpiled in memory
 * (see `qaap-fast-test-hook.cjs`) and only the specs that import them, directly or not and across
 * `@theia/qaap-*` packages, are run.
 *
 * This is the edit loop, not the gate. It does not type-check, does not see dependencies that are not
 * imports (fixtures, CSS, files read from disk), and Node processes a spec spawns still load `lib/`.
 * Run `npm run qaap:compile:changed` and `npm run qaap:test:changed` before a PR.
 *
 * Usage:
 *   npm run qaap:test:fast                                   # everything changed vs origin/master
 *   npm run qaap:test:fast -- packages/qaap-x/src/node/a.ts  # specs that import a.ts
 *   npm run qaap:test:fast -- packages/qaap-x/src/node/a.spec.ts --grep "pattern"
 *   npm run qaap:test:fast -- --dry-run [--base <ref>] [paths...]
 */
'use strict';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedFiles } from './qaap-compile.mjs';
import { readPackageMochaRequires } from './qaap-parallel-mocha.mjs';
import { SPEC_NODE_FLAGS } from './qaap-run-mocha.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_RE = /\.[^/\\]*spec\.tsx?$/;
const SOURCE_RE = /(?<!\.d)\.tsx?$/;
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

/** Every module specifier in a source. Comments may add false edges, which only run an extra spec. */
export function extractImports(source) {
    return [...source.matchAll(IMPORT_RE)].map(match => match[2]);
}

/** All TypeScript sources of the `packages/qaap-*` packages. */
export function listSources(rootDir) {
    const packagesDir = path.join(rootDir, 'packages');
    return fs.readdirSync(packagesDir)
        .filter(name => name.startsWith('qaap-') && fs.existsSync(path.join(packagesDir, name, 'src')))
        .flatMap(name => {
            const src = path.join(packagesDir, name, 'src');
            return fs.readdirSync(src, { recursive: true }).filter(file => SOURCE_RE.test(file)).map(file => path.join(src, file));
        });
}

function resolveImport(rootDir, fromFile, specifier, known) {
    let base;
    if (specifier.startsWith('.')) {
        base = path.resolve(path.dirname(fromFile), specifier);
    } else {
        const match = /^@theia\/(qaap-[^/]+)\/lib\/(.+)$/.exec(specifier);
        if (!match) {
            return undefined;
        }
        base = path.join(rootDir, 'packages', match[1], 'src', match[2]);
    }
    base = base.replace(/\.js$/, '');
    return [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find(file => known.has(file));
}

/** Specs that are, or transitively import, one of `changed` (absolute paths), sorted. */
export function findAffectedSpecs(rootDir, changed) {
    const known = new Set(listSources(rootDir));
    const importers = new Map();
    for (const file of known) {
        for (const specifier of extractImports(fs.readFileSync(file, 'utf8'))) {
            const target = resolveImport(rootDir, file, specifier, known);
            if (target) {
                importers.set(target, [...(importers.get(target) ?? []), file]);
            }
        }
    }
    const affected = new Set(changed.filter(file => known.has(file)));
    for (const file of affected) { // a Set visits the entries added while iterating
        for (const importer of importers.get(file) ?? []) {
            affected.add(importer);
        }
    }
    return [...affected].filter(file => SPEC_RE.test(file)).sort();
}

export function parseArgs(argv) {
    const options = { base: 'origin/master', dryRun: false, paths: [], mochaArgs: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (['--base', '--grep', '-g', '--reporter', '-R'].includes(arg)) {
            const value = argv[++i];
            if (value === undefined) {
                throw new Error(`${arg} needs a value`);
            }
            if (arg === '--base') {
                options.base = value;
            } else {
                options.mochaArgs.push(arg, value);
            }
        } else if (arg === '--bail' || arg === '-b') {
            options.mochaArgs.push(arg);
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            options.paths.push(arg);
        }
    }
    return options;
}

/** Splits specs into jobs of at most `size` files, dealt round-robin so slow neighbours spread out. */
export function splitSpecs(specs, size = 40) {
    const jobs = Array.from({ length: Math.ceil(specs.length / size) }, () => []);
    specs.forEach((spec, index) => jobs[index % jobs.length].push(spec));
    return jobs;
}

/** Runs specs of one package in one Mocha process with its own temp dir; resolves to its exit code. */
export function runSpecs(rootDir, pkgDir, specs, mochaArgs, live) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-fast-test-'));
    // Mocha only accepts files that exist, and a new spec has no lib file yet: load them all from one entry.
    const entry = path.join(tmp, 'entry.js');
    const libFiles = specs.map(spec => path.join(pkgDir, 'lib', path.relative(path.join(pkgDir, 'src'), spec).replace(/\.tsx?$/, '.js')));
    fs.writeFileSync(entry, libFiles.map(file => `require(${JSON.stringify(file)});\n`).join(''));
    const requires = readPackageMochaRequires(pkgDir).flatMap(request => ['--require', request]);
    return new Promise(resolve => {
        const child = spawn(process.execPath, [
            ...SPEC_NODE_FLAGS,
            path.join(rootDir, 'node_modules', 'mocha', 'bin', 'mocha.js'),
            '--config', path.join(rootDir, 'configs', 'mocharc.yml'),
            '--require', path.join(ROOT, 'scripts', 'qaap-fast-test-hook.cjs'),
            ...requires, ...(live ? [] : ['--reporter', 'dot']), ...mochaArgs, entry,
        ], {
            cwd: pkgDir,
            stdio: live ? 'inherit' : ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, QAAP_FAST_TEST_HOOK: '1', TMPDIR: tmp, TEMP: tmp, TMP: tmp },
        });
        const output = [];
        child.stdout?.on('data', chunk => output.push(chunk));
        child.stderr?.on('data', chunk => output.push(chunk));
        const finish = code => {
            fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
            process.stdout.write(Buffer.concat(output));
            resolve(code);
        };
        child.on('error', error => { output.push(Buffer.from(`${error.message}\n`)); finish(1); });
        child.on('close', code => finish(code ?? 1));
    });
}

async function main() {
    const startedAt = Date.now();
    const options = parseArgs(process.argv.slice(2));
    const paths = options.paths.length > 0
        ? options.paths.map(file => path.resolve(file))
        : collectChangedFiles(ROOT, options.base).map(file => path.join(ROOT, file)).filter(file => fs.existsSync(file));
    const missing = paths.filter(file => !fs.existsSync(file));
    if (missing.length > 0) {
        throw new Error(`No such file: ${missing.join(', ')}`);
    }
    const specs = findAffectedSpecs(ROOT, paths);
    const byPackage = new Map();
    for (const spec of specs) {
        const pkgDir = path.join(ROOT, ...path.relative(ROOT, spec).split(path.sep).slice(0, 2));
        byPackage.set(pkgDir, [...(byPackage.get(pkgDir) ?? []), spec]);
    }
    console.log(`[qaap-fast-test] ${specs.length} affected spec file(s) in ${byPackage.size} package(s).`);
    if (options.dryRun) {
        specs.forEach(spec => console.log(`  ${path.relative(ROOT, spec)}`));
        return;
    }
    if (specs.length === 0 && options.paths.length > 0) {
        throw new Error('No spec imports the given files; nothing was tested.');
    }
    const jobs = [...byPackage].flatMap(([pkgDir, pkgSpecs]) => splitSpecs(pkgSpecs).map(files => ({ pkgDir, files })));
    // Each Mocha process holds a few hundred MB, and other agents share the machine: use a third of the cores, up to 4.
    const workers = Math.min(jobs.length, 4, Math.max(1, Math.floor(os.cpus().length / 3)));
    const queue = [...jobs];
    let failed = 0;
    await Promise.all(Array.from({ length: workers }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
            const code = await runSpecs(ROOT, job.pkgDir, job.files, options.mochaArgs, jobs.length === 1);
            console.log(`[qaap-fast-test] ${path.relative(ROOT, job.pkgDir)}: ${job.files.length} spec file(s), ${code === 0 ? 'OK' : 'FAILED'}`);
            failed += code === 0 ? 0 : 1;
        }
    }));
    console.log(`[qaap-fast-test] ${failed ? `${failed} of ${jobs.length} job(s) FAILED` : 'OK'} in ${((Date.now() - startedAt) / 1000).toFixed(1)}s. Not type-checked: run \`npm run qaap:compile:changed\` before a PR.`);
    process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
    main().catch(error => {
        console.error(`[qaap-fast-test] ${error.message}`);
        process.exit(2);
    });
}
