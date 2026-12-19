// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveQaapArgvConfiguredPort, resolveQaapProjectConfiguredPort } from './qaap-project-configured-port';

describe('resolveQaapProjectConfiguredPort', () => {
    let dir: string;

    const writeManifest = (manifest: object): void => {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    };

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-configured-port-')));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reads server.port from vite.config.js for a Vite project whose dev script is plain vite', () => {
        writeManifest({ scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' } });
        fs.writeFileSync(path.join(dir, 'vite.config.js'), 'export default { server: { port: 5199 } };');
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(5199);
        expect(resolveQaapProjectConfiguredPort(dir)).to.equal(5199);
    });

    it('reads the port pinned in the named script', () => {
        writeManifest({ scripts: { dev: 'next dev -p 4000' } });
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(4000);
    });

    it('returns undefined, never a framework default, for a project that pins nothing', () => {
        writeManifest({ scripts: { dev: 'next dev' }, dependencies: { next: '14.0.0' } });
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(undefined);
    });

    it('ignores a vite.config port when the project does not use Vite', () => {
        writeManifest({ scripts: { dev: 'node server.js' } });
        fs.writeFileSync(path.join(dir, 'vite.config.js'), 'export default { server: { port: 5199 } };');
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(undefined);
    });

    it('reads server.port for a SvelteKit project', () => {
        writeManifest({ scripts: { dev: 'vite dev' }, devDependencies: { '@sveltejs/kit': '^2.0.0' } });
        fs.writeFileSync(path.join(dir, 'vite.config.ts'), 'export default { server: { port: 5210 } };');
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(5210);
    });

    it('prefers a port pinned in the script over the Vite config', () => {
        writeManifest({ scripts: { dev: 'vite --port 5300' }, devDependencies: { vite: '^5.0.0' } });
        fs.writeFileSync(path.join(dir, 'vite.config.js'), 'export default { server: { port: 5199 } };');
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(5300);
    });

    it('checks dev and start when no script name is given', () => {
        writeManifest({ scripts: { start: 'serve -l 6000 -p 6000' } });
        expect(resolveQaapProjectConfiguredPort(dir)).to.equal(6000);
    });

    it('returns undefined when there is no readable package.json', () => {
        expect(resolveQaapProjectConfiguredPort(dir, 'dev')).to.equal(undefined);
    });
});

describe('resolveQaapArgvConfiguredPort', () => {
    let dir: string;

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-argv-port-')));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('prefers a literal --port in the argv', () => {
        expect(resolveQaapArgvConfiguredPort(dir, ['npx', 'vite', '--port', '5300'])).to.equal(5300);
    });

    it('ignores the {{PORT}} placeholder', () => {
        expect(resolveQaapArgvConfiguredPort(dir, ['python3', '-m', 'http.server', '{{PORT}}'])).to.equal(undefined);
    });

    it('uses the project-configured port of a package script the argv runs', () => {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' } }));
        fs.writeFileSync(path.join(dir, 'vite.config.js'), 'export default { server: { port: 5199 } };');
        expect(resolveQaapArgvConfiguredPort(dir, ['npm', 'run', 'dev'])).to.equal(5199);
    });

    it('reads the Vite config when the argv runs the vite binary directly', () => {
        fs.writeFileSync(path.join(dir, 'vite.config.ts'), 'export default defineConfig({ server: { port: 5199 } });');
        expect(resolveQaapArgvConfiguredPort(dir, ['npx', 'vite'])).to.equal(5199);
        expect(resolveQaapArgvConfiguredPort(dir, ['node_modules/.bin/vite', 'dev'])).to.equal(5199);
        expect(resolveQaapArgvConfiguredPort(dir, ['npx', 'serve'])).to.equal(undefined);
    });
});
