// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { removeFromCache } from './dynamic-require.js';

const nodeRequire = createRequire(import.meta.url);

describe('removeFromCache', () => {
    let dir: string;

    beforeEach(() => {
        // Node keys the require cache by real path; on macOS the tmp dir is a symlink (/var -> /private/var).
        dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dynamic-require-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('does not throw on the plain JSON entries that ESM imports leave in the require cache', async () => {
        const jsonPath = path.join(dir, 'data.json');
        const modulePath = path.join(dir, 'importer.mjs');
        fs.writeFileSync(jsonPath, '{"answer":42}');
        fs.writeFileSync(modulePath, 'import data from \'./data.json\' with { type: \'json\' };\nexport default data;\n');
        await import(pathToFileURL(modulePath).href);
        try {
            const jsonEntry = nodeRequire.cache[jsonPath];
            expect(jsonEntry, 'the ESM JSON import should be cached').to.not.equal(undefined);
            expect(jsonEntry).to.not.have.property('id');
            expect(() => removeFromCache(() => false)).to.not.throw();
        } finally {
            delete nodeRequire.cache[jsonPath];
        }
    });

    it('still removes CommonJS modules that match the filter', () => {
        const modulePath = path.join(dir, 'plain.cjs');
        fs.writeFileSync(modulePath, 'module.exports = { value: 1 };\n');
        nodeRequire(modulePath);
        expect(nodeRequire.cache[modulePath]).to.not.equal(undefined);
        removeFromCache(mod => mod.id === modulePath);
        expect(nodeRequire.cache[modulePath]).to.equal(undefined);
    });
});
