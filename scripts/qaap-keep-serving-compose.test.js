// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

'use strict';

// Every QAAP_TENANT_KEEP_SERVING_* variable that the control plane reads must be passed by docker-compose.yml (a value in
// .env does nothing otherwise), with the default the code uses.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');

/** Non-test source files of the qaap packages, where the control plane reads its settings. */
function sourceFiles(directory, found = []) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== 'test' && entry.name !== 'node_modules' && entry.name !== 'lib') {
                sourceFiles(file, found);
            }
        } else if (/\.tsx?$/.test(entry.name) && !/\.(?:slow-|ui-)?spec\.tsx?$|\.d\.ts$/.test(entry.name)) {
            found.push(file);
        }
    }
    return found;
}

function readVariables() {
    const names = new Set();
    const packages = path.join(ROOT, 'packages');
    for (const name of fs.readdirSync(packages).filter(entry => entry.startsWith('qaap-'))) {
        const src = path.join(packages, name, 'src');
        if (!fs.existsSync(src)) {
            continue;
        }
        for (const file of sourceFiles(src)) {
            for (const [variable] of fs.readFileSync(file, 'utf8').matchAll(/QAAP_TENANT_KEEP_SERVING_[A-Z_]+/g)) {
                names.add(variable);
            }
        }
    }
    return [...names].sort();
}

test('docker-compose.yml passes every keep-serving variable the control plane reads', () => {
    const read = readVariables();
    assert.ok(read.length >= 3, `expected the keep-serving settings in the sources, found ${read.join(', ')}`);
    const missing = read.filter(variable => !new RegExp(`^\\s+${variable}: `, 'm').test(compose));
    assert.deepStrictEqual(missing, [], `not passed by docker-compose.yml (set in .env they would do nothing): ${missing.join(', ')}`);
});

test('docker-compose.yml passes the absolute cap with its default, 12 h in milliseconds', () => {
    assert.match(compose, /^\s+QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS: \$\{QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS:-43200000\}/m);
});

test('docker-compose.yml passes the keep limit with its default, 2 h in milliseconds', () => {
    assert.match(compose, /^\s+QAAP_TENANT_KEEP_SERVING_MAX_MS: \$\{QAAP_TENANT_KEEP_SERVING_MAX_MS:-7200000\}/m);
});
