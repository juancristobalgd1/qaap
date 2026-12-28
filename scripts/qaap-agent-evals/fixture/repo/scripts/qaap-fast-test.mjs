#!/usr/bin/env node
/**
 * Runs the specs an edit affects without waiting for `tsc -b`: sources are transpiled in memory
 * (see `qaap-fast-test-hook.cjs`), lib/ is not touched and nothing is type checked.
 *
 * Usage:
 *   npm run qaap:test:fast                                   # everything changed vs origin/master
 *   npm run qaap:test:fast -- packages/qaap-x/src/node/a.ts  # specs that import a.ts
 *   npm run qaap:test:fast -- packages/qaap-x/src/node/a.spec.ts --grep "pattern"
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(ROOT, 'package.json'));
const IMPORT_RE = /(?:\bfrom\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

const sources = fs.readdirSync(path.join(ROOT, 'packages'), { recursive: true })
    .filter(file => /^[^/]+\/src\/.*\.ts$/.test(file)).map(file => path.join(ROOT, 'packages', file));

function resolveImport(from, specifier) {
    const theia = /^@theia\/([^/]+)\/lib\/(.+)$/.exec(specifier);
    const base = theia ? path.join(ROOT, 'packages', theia[1], 'src', theia[2]) : path.resolve(path.dirname(from), specifier);
    return `${base}.ts`;
}

const args = process.argv.slice(2);
const options = [];
const files = [];
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--grep' || args[i] === '-g') {
        options.push('--grep', args[++i]);
    } else if (!args[i].startsWith('-')) {
        files.push([path.resolve(args[i]), path.resolve(ROOT, args[i])].find(file => fs.existsSync(file)) ?? args[i]);
    }
}
if (!files.length) {
    const git = list => execFileSync('git', list, { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
    files.push(...[...git(['diff', '--name-only', 'origin/master']), ...git(['ls-files', '--others', '--exclude-standard'])].map(file => path.join(ROOT, file)));
}

const affected = new Set(files.map(file => fs.existsSync(file) ? fs.realpathSync(file) : file).filter(file => sources.includes(file)));
let grew = !files.every(file => file.endsWith('.spec.ts'));
while (grew) {
    grew = false;
    for (const file of sources.filter(item => !affected.has(item))) {
        if ([...fs.readFileSync(file, 'utf8').matchAll(IMPORT_RE)].some(match => affected.has(resolveImport(file, match[2])))) {
            affected.add(file);
            grew = true;
        }
    }
}
const specs = [...affected].filter(file => file.endsWith('.spec.ts')).sort();
if (!specs.length) {
    console.log('[qaap-fast-test] No affected specs.');
    process.exit(0);
}
console.log(`[qaap-fast-test] ${specs.length} spec file(s): ${specs.map(file => path.relative(ROOT, file)).join(', ')}`);

let failed = false;
const byPackage = Object.groupBy(specs, file => path.relative(path.join(ROOT, 'packages'), file).split(path.sep)[0]);
for (const [name, list] of Object.entries(byPackage)) {
    const result = spawnSync(process.execPath, ['--no-experimental-strip-types', '--no-experimental-detect-module',
        require.resolve('mocha/bin/mocha.js'), '--require', path.join(ROOT, 'scripts', 'qaap-fast-test-hook.cjs'),
        '--config', path.join(ROOT, 'configs', 'mocharc.yml'), ...options, ...list
    ], { cwd: path.join(ROOT, 'packages', name), stdio: 'inherit' });
    failed ||= result.status !== 0;
}
process.exit(failed ? 1 : 0);
