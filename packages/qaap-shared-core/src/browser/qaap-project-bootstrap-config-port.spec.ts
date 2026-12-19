// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    parseQaapViteConfigServerPort,
    qaapKindReadsViteConfigPort,
    QAAP_VITE_CONFIG_FILE_NAMES,
} from './qaap-project-bootstrap-config-port';

describe('parseQaapViteConfigServerPort', () => {

    it('reads server.port from a plain object export', () => {
        expect(parseQaapViteConfigServerPort('export default { server: { port: 5199 } };')).to.equal(5199);
    });

    it('reads server.port from a defineConfig call that also sets host', () => {
        const source = [
            'import { defineConfig } from \'vite\';',
            'export default defineConfig({',
            '    server: {',
            '        host: true,',
            '        port: 5199,',
            '    },',
            '});',
        ].join('\n');
        expect(parseQaapViteConfigServerPort(source)).to.equal(5199);
    });

    it('reads server.port from a TypeScript config with type annotations', () => {
        const source = [
            'import type { UserConfig } from \'vite\';',
            'const config: UserConfig = { server: { port: 5199, strictPort: true } };',
            'export default config;',
        ].join('\n');
        expect(parseQaapViteConfigServerPort(source)).to.equal(5199);
    });

    it('ignores a commented-out port inside server', () => {
        const source = [
            'export default {',
            '    server: {',
            '        // port: 3000,',
            '    },',
            '};',
        ].join('\n');
        expect(parseQaapViteConfigServerPort(source)).to.equal(undefined);
    });

    it('ignores a commented-out port and reads the live one', () => {
        const source = [
            'export default {',
            '    server: {',
            '        // port: 3000,',
            '        /* port: 4000, */',
            '        port: 5199,',
            '    },',
            '};',
        ].join('\n');
        expect(parseQaapViteConfigServerPort(source)).to.equal(5199);
    });

    it('keeps a // inside a string literal from hiding the port on the same line', () => {
        const source = 'export default { server: { open: \'http://localhost\', port: 5199 } };';
        expect(parseQaapViteConfigServerPort(source)).to.equal(5199);
    });

    it('does not match a preview-only port', () => {
        expect(parseQaapViteConfigServerPort('export default { preview: { port: 4173 } };')).to.equal(undefined);
    });

    it('does not match a port that sits outside the server object', () => {
        const source = 'export default { preview: { port: 4173 }, build: { port: 6000 } };';
        expect(parseQaapViteConfigServerPort(source)).to.equal(undefined);
    });

    it('returns undefined for a privileged port', () => {
        expect(parseQaapViteConfigServerPort('export default { server: { port: 80 } };')).to.equal(undefined);
    });

    it('returns undefined when the config has no server object', () => {
        expect(parseQaapViteConfigServerPort('export default { build: { outDir: \'dist\' } };')).to.equal(undefined);
    });

    it('returns undefined when the port is not a literal number', () => {
        expect(parseQaapViteConfigServerPort('export default { server: { port: Number(process.env.PORT) } };')).to.equal(undefined);
    });
});

describe('qaapKindReadsViteConfigPort', () => {

    it('is true for Vite-based kinds', () => {
        expect(qaapKindReadsViteConfigPort('node-vite')).to.equal(true);
        expect(qaapKindReadsViteConfigPort('node-svelte')).to.equal(true);
    });

    it('is false for other kinds', () => {
        expect(qaapKindReadsViteConfigPort('node-next')).to.equal(false);
        expect(qaapKindReadsViteConfigPort('node-generic')).to.equal(false);
        expect(qaapKindReadsViteConfigPort('static')).to.equal(false);
    });
});

describe('QAAP_VITE_CONFIG_FILE_NAMES', () => {

    it('lists the Vite config file names in resolution order', () => {
        expect(QAAP_VITE_CONFIG_FILE_NAMES[0]).to.equal('vite.config.ts');
        expect(QAAP_VITE_CONFIG_FILE_NAMES).to.include('vite.config.js');
        expect(QAAP_VITE_CONFIG_FILE_NAMES).to.have.lengthOf(6);
    });
});
