// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Every `@theia/qaap-*` package that a mobile-allowlisted package imports at runtime (not `import type`) in its
 * browser or common code must itself be allowlisted in `qaapMobile.frontendModules`. Otherwise its services are
 * unbound in the `bundle-mobile` entry and the Work Hub fails at boot with "No matching bindings".
 */
describe('qaapMobile allowlist covers runtime qaap dependencies', () => {

    const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
    const productPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'qaap-product', 'package.json'), 'utf8'));
    const allowed = new Set<string>(productPackage.qaapMobile.frontendModules);
    const RUNTIME_QAAP_IMPORT = /^import\s+(?!type\b)[^;]*?from\s+'(@theia\/qaap-[a-z-]+)\//gm;

    function sourceFiles(directory: string): string[] {
        if (!fs.existsSync(directory)) {
            return [];
        }
        return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                return sourceFiles(file);
            }
            return /\.tsx?$/.test(entry.name) && !/\.spec\.tsx?$|\/test\//.test(file) ? [file] : [];
        });
    }

    function runtimeQaapImports(packageName: string): Set<string> {
        const packageDirectory = path.join(repoRoot, 'packages', packageName.split('/')[1], 'src');
        const imports = new Set<string>();
        for (const subdirectory of ['browser', 'common']) {
            for (const file of sourceFiles(path.join(packageDirectory, subdirectory))) {
                for (const match of fs.readFileSync(file, 'utf8').matchAll(RUNTIME_QAAP_IMPORT)) {
                    imports.add(match[1]);
                }
            }
        }
        return imports;
    }

    it('allowlists @theia/qaap-plugins (the Work Hub injects its availability service)', () => {
        expect(allowed.has('@theia/qaap-plugins')).to.equal(true);
    });

    it('allowlists every qaap package that an allowlisted package imports at runtime', () => {
        const missing: string[] = [];
        for (const packageName of allowed) {
            if (!packageName.startsWith('@theia/qaap-')) {
                continue;
            }
            for (const dependency of runtimeQaapImports(packageName)) {
                if (!allowed.has(dependency)) {
                    missing.push(`${packageName} -> ${dependency}`);
                }
            }
        }
        expect(missing).to.deep.equal([]);
    });
});
