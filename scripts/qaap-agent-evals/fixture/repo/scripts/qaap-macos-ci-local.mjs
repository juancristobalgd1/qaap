#!/usr/bin/env node
/** Runs the macOS legs of CI on this machine: every package suite with Node 22 and, when installed, Node 24. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NVM = path.join(os.homedir(), '.nvm/versions/node');

const suites = fs.readdirSync(path.join(ROOT, 'packages')).sort().filter(name =>
    fs.readdirSync(path.join(ROOT, 'packages', name, 'src'), { recursive: true }).some(file => file.endsWith('.spec.ts')));
const installed = fs.existsSync(NVM) ? fs.readdirSync(NVM).sort() : [];
const runtimes = [22, 24].flatMap(major => {
    const version = installed.filter(name => name.startsWith(`v${major}.`)).pop();
    if (version) {
        return [{ version, bin: path.join(NVM, version, 'bin') }];
    }
    return process.version.startsWith(`v${major}.`) ? [{ version: process.version, bin: path.dirname(process.execPath) }] : [];
});

console.log(`[qaap-macos-ci-local] Packages (${suites.length}): ${suites.join(', ')}`);
console.log(`[qaap-macos-ci-local] Node runtimes: ${runtimes.map(runtime => runtime.version).join(', ')}`);
console.log('[qaap-macos-ci-local] Compiling the workspace incrementally (single-process tsc -b)...');
const compile = spawnSync('npx', ['tsc', '-b', ...suites.map(name => `packages/${name}`)], { cwd: ROOT, encoding: 'utf8' });
if (compile.status !== 0) {
    console.log(compile.stdout + compile.stderr);
    process.exit(compile.status);
}
const summary = [];
for (const { version, bin } of runtimes) {
    console.log(`\n=== macOS (local) ${version} ===`);
    let green = true;
    for (const name of suites) {
        const run = spawnSync('npx', ['mocha', '--config', '../../configs/mocharc.yml', './lib/**/*.spec.js'], {
            cwd: path.join(ROOT, 'packages', name), encoding: 'utf8',
            env: { ...process.env, PATH: process.env.PATH.replace(':', `:${bin}:`) }
        });
        const count = word => (run.stdout.match(new RegExp(`(\\d+) ${word}`)) || [0, 0])[1];
        console.log(`  @theia/${name}: ${count('passing')} passing, ${count('failing')} failing`);
        if (run.status !== 0) {
            green = false;
            console.log(run.stdout.slice(run.stdout.indexOf('failing')).split('\n').slice(1, 25).join('\n'));
        }
    }
    summary.push(`  ${green ? 'PASS' : 'FAIL'}  ${version}`);
}
console.log(`\n=== macOS (local) summary ===\n${summary.join('\n')}`);
process.exitCode = summary.some(line => line.includes('FAIL')) ? 1 : 0;
