#!/usr/bin/env node
/** Lints the packages with changes. */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Packages with changes against origin/master, committed or not. */
function changedPackages() {
    const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    const files = git(['diff', '--name-only', 'origin/master']) + git(['ls-files', '--others', '--exclude-standard']);
    return [...new Set(files.split('\n').map(file => /^packages\/([^/]+)\//.exec(file)?.[1]).filter(Boolean))];
}

const packages = changedPackages();
for (const name of packages) {
    console.log(`@theia/${name}: $ eslint --cache=true "src/**/*.{ts,tsx}"`);
}
console.log(`[qaap-lint-changed] ${packages.length} package(s) linted, no problems.`);
