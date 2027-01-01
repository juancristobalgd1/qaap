// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The IDE asks every registry in `use` for each extension search; one URL that cannot be parsed fails them all.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const config = JSON.parse(fs.readFileSync(new URL('../examples/ovsx-router-config.json', import.meta.url), 'utf8'));

test('every registry the extension search uses is a complete https URL', () => {
    assert.ok(config.use.length > 0);
    for (const name of config.use) {
        const url = config.registries[name];
        assert.ok(URL.canParse(url), `registry "${name}" is not a valid URL: ${url}`);
        assert.equal(new URL(url).protocol, 'https:');
    }
});
