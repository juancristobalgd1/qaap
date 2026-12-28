#!/usr/bin/env node
/** Runs the specs of the packages with changes, against their compiled lib/. */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Packages with changes against origin/master, committed or not. */
function changedPackages() {
    const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    const files = git(['diff', '--name-only', 'origin/master']) + git(['ls-files', '--others', '--exclude-standard']);
    return [...new Set(files.split('\n').map(file => /^packages\/([^/]+)\//.exec(file)?.[1]).filter(Boolean))];
}

const packages = changedPackages().filter(name => name.startsWith('qaap-'));
if (!packages.length) {
    console.log('[qaap-test-changed] No changed @theia/qaap-* packages vs origin/master.');
    process.exit(0);
}
console.log(`[qaap-test-changed] Running ${packages.length} affected package(s): ${packages.join(', ')}`);
const failed = packages.filter(name => spawnSync('npm', ['test'], { cwd: path.join(ROOT, 'packages', name), stdio: 'inherit' }).status !== 0);
process.exit(failed.length ? 1 : 0);
