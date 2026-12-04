// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';
import { QaapRemoteFrontendCompression } from './qaap-remote-frontend-compression';

class TestCompression extends QaapRemoteFrontendCompression {
    cacheDirectory = '';
    protected override getCacheDirectory(): string {
        return this.cacheDirectory;
    }
}

describe('qaap remote frontend compression', () => {

    let root: string;
    let project: string;
    let contribution: TestCompression;

    /** Repetitive text, as bundled code is: it compresses well. */
    const script = (seed: string): string => `// ${seed}\n` + 'function qaapExample() { return [1, 2, 3].map(value => value * 2); }\n'.repeat(400);

    const write = (relative: string, content: string): void => {
        const file = path.join(project, 'lib', 'frontend', relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };

    const register = async (): Promise<Map<string, string>> => {
        const registry = new QaapRemoteCopyRegistry();
        await contribution.copy(registry);
        return new Map(registry.getFiles().map(file => [file.target, file.path]));
    };

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-br-')));
        project = path.join(root, 'app');
        contribution = new TestCompression();
        contribution.cacheDirectory = path.join(root, 'cache');
        Object.assign(contribution, { applicationPackage: { projectPath: project } });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('adds a .br next to every script and style sheet, at the path the remote backend looks for it', async () => {
        write('bundle.js', script('bundle'));
        write('bundle.css', '.a { color: red; }\n'.repeat(1000));
        write('nested/worker.js', script('worker'));

        const files = await register();

        expect(Array.from(files.keys()).sort()).to.deep.equal([
            'lib/frontend/bundle.css.br',
            'lib/frontend/bundle.js.br',
            'lib/frontend/nested/worker.js.br'
        ]);
        const compressed = fs.readFileSync(files.get('lib/frontend/bundle.js.br')!);
        expect(zlib.brotliDecompressSync(compressed).toString()).to.equal(script('bundle'));
        expect(compressed.length).to.be.lessThan(fs.statSync(path.join(project, 'lib', 'frontend', 'bundle.js')).size / 10);
        expect(zlib.brotliDecompressSync(fs.readFileSync(files.get('lib/frontend/nested/worker.js.br')!)).toString()).to.equal(script('worker'));
    });

    it('leaves out source maps, small files, other types and files that already have a companion', async () => {
        write('bundle.js', script('bundle'));
        write('bundle.js.map', script('map'));
        write('tiny.js', 'x');
        write('index.html', '<html>'.repeat(5000));
        write('logo.png', 'png'.repeat(5000));
        write('chunk-AAAA.js', script('chunk'));
        write('chunk-AAAA.js.br', 'already compressed');

        expect(Array.from((await register()).keys())).to.deep.equal(['lib/frontend/bundle.js.br']);
    });

    it('compresses a version of a file once: the second connection reuses the cached companion', async () => {
        write('bundle.js', script('bundle'));
        const first = (await register()).get('lib/frontend/bundle.js.br')!;
        const cachedAt = fs.statSync(first).mtimeMs;
        await new Promise(resolve => setTimeout(resolve, 20));

        const second = (await register()).get('lib/frontend/bundle.js.br')!;

        expect(second).to.equal(first);
        expect(fs.statSync(second).mtimeMs).to.equal(cachedAt);
        expect(fs.readdirSync(contribution.cacheDirectory)).to.have.length(1);
    });

    it('compresses again when the file changes, and never leaves a partial file in the cache', async () => {
        write('bundle.js', script('one'));
        const first = (await register()).get('lib/frontend/bundle.js.br')!;
        write('bundle.js', script('the second build'));

        const second = (await register()).get('lib/frontend/bundle.js.br')!;

        expect(second).to.not.equal(first);
        expect(zlib.brotliDecompressSync(fs.readFileSync(second)).toString()).to.equal(script('the second build'));
        expect(fs.readdirSync(contribution.cacheDirectory).filter(name => name.endsWith('.partial'))).to.deep.equal([]);
    });

    it('replaces a planted or group-writable cache entry with its own compression, and keeps the folder private', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        write('bundle.js', script('bundle'));
        const first = (await register()).get('lib/frontend/bundle.js.br')!;
        expect(fs.statSync(contribution.cacheDirectory).mode & 0o077).to.equal(0);
        // Another writer: a payload in the cache entry, left writable by the group.
        fs.writeFileSync(first, zlib.brotliCompressSync(Buffer.from('alert("planted")')));
        fs.chmodSync(first, 0o664);

        const second = (await register()).get('lib/frontend/bundle.js.br')!;

        expect(zlib.brotliDecompressSync(fs.readFileSync(second)).toString()).to.equal(script('bundle'));
        expect(fs.statSync(second).mode & 0o022).to.equal(0);
    });

    it('refuses a cache folder that is a link to somewhere else', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        const elsewhere = path.join(path.dirname(contribution.cacheDirectory), 'elsewhere');
        fs.mkdirSync(elsewhere, { recursive: true });
        fs.symlinkSync(elsewhere, contribution.cacheDirectory);
        write('bundle.js', script('bundle'));

        const registered = await register();

        // Not compressed (the raw file is uploaded), and nothing was written through the link.
        expect(registered.get('lib/frontend/bundle.js.br')).to.equal(undefined);
        expect(fs.readdirSync(elsewhere)).to.deep.equal([]);
    });

    it('uploads the file uncompressed instead of failing the connection when it cannot be compressed', async () => {
        write('bundle.js', script('bundle'));
        write('other.js', script('other'));
        const original = contribution.compressCached.bind(contribution);
        contribution.compressCached = async (source: string) => {
            if (source.endsWith('bundle.js')) {
                throw new Error('disk full');
            }
            return original(source);
        };
        const warn = console.warn;
        console.warn = (): void => undefined;
        try {
            expect(Array.from((await register()).keys())).to.deep.equal(['lib/frontend/other.js.br']);
        } finally {
            console.warn = warn;
        }
    });

    it('does nothing when the application has no frontend folder', async () => {
        expect((await register()).size).to.equal(0);
    });

    it('refuses a registry that is not the Qaap one', async () => {
        let failure: Error | undefined;
        try {
            await contribution.copy({ file: () => undefined, glob: async () => undefined, directory: async () => undefined } as never);
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('QaapRemoteCopyRegistry');
    });
});
