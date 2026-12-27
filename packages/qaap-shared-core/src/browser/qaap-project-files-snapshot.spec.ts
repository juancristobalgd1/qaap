// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The detector's imports touch the DOM while loading; give them one only for the import.
const disableImportJSDOM = enableJSDOM();
const browserGlobals = globalThis as unknown as { DragEvent?: unknown };
if (!browserGlobals.DragEvent) {
    browserGlobals.DragEvent = class DragEvent { };
}

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { QaapProjectBootstrapDetector } from './qaap-project-bootstrap-detector';
import { QaapProjectFilesSnapshot } from './qaap-project-files-snapshot';
disableImportJSDOM();

const ROOT = new URI('file:///work/project');

/** Files in memory behind an asynchronous service that counts requests, and how many had to wait for another one. */
class CountingFileService {
    readonly requests: string[] = [];
    roundTrips = 0;
    unreadable: string | undefined;
    protected running = 0;

    constructor(readonly files: Record<string, string>) { }

    exists(uri: URI): Promise<boolean> {
        return this.request('exists', uri, path => path === '' || this.paths().some(file => file === path || file.startsWith(`${path}/`)));
    }

    read(uri: URI): Promise<{ value: string }> {
        return this.request('read', uri, path => {
            if (this.files[path] === undefined) {
                throw new Error('not found');
            }
            return { value: this.files[path] };
        });
    }

    resolve(uri: URI): Promise<unknown> {
        return this.request('resolve', uri, path => {
            const prefix = path ? `${path}/` : '';
            const inside = path === this.unreadable ? [] : this.paths().filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
            return {
                resource: uri,
                name: uri.path.base,
                isDirectory: true,
                children: [...new Set(inside.map(file => file.split('/')[0]))].map(name => {
                    const isFile = inside.includes(name);
                    return { resource: uri.resolve(name), name, isFile, isDirectory: !isFile };
                }),
            };
        });
    }

    protected paths(): string[] {
        return Object.keys(this.files);
    }

    protected async request<T>(kind: string, uri: URI, answer: (path: string) => T): Promise<T> {
        const path = ROOT.relative(uri)?.toString() ?? '';
        this.requests.push(`${kind} ${path}`);
        if (this.running++ === 0) {
            this.roundTrips++;
        }
        await new Promise(resolve => setImmediate(resolve));
        this.running--;
        return answer(path);
    }
}

function snapshotOf(files: CountingFileService): QaapProjectFilesSnapshot {
    return new QaapProjectFilesSnapshot(files as unknown as ConstructorParameters<typeof QaapProjectFilesSnapshot>[0], ROOT);
}

function detectorOf(files: CountingFileService): QaapProjectBootstrapDetector {
    const detector = new QaapProjectBootstrapDetector();
    (detector as unknown as { fileService: CountingFileService }).fileService = files;
    return detector;
}

describe('QaapProjectFilesSnapshot', () => {

    it('answers from the folder listing, and asks only for what the listing cannot tell', async () => {
        const files = new CountingFileService({ 'package.json': '{}', 'src/a.ts': '', 'Index.html': '' });
        const snapshot = snapshotOf(files);
        await snapshot.resolve(ROOT);
        files.requests.length = 0;

        expect(await snapshot.exists(ROOT.resolve('package.json'))).to.equal(true);
        expect(await snapshot.exists(ROOT.resolve('go.mod'))).to.equal(false);
        expect(await snapshot.exists(ROOT.resolve('docs/demo/index.html'))).to.equal(false);
        expect(files.requests).to.deep.equal([]);

        await snapshot.exists(ROOT.resolve('src/a.ts'));
        await snapshot.exists(ROOT.resolve('src/a.ts'));
        // The disk may be case-insensitive.
        await snapshot.exists(ROOT.resolve('index.html'));
        expect(files.requests).to.deep.equal(['exists src/a.ts', 'exists index.html']);
    });

    it('does not take an empty listing for proof: the file service reports an unreadable folder that way', async () => {
        const files = new CountingFileService({ 'package.json': '{}' });
        files.unreadable = '';
        const snapshot = snapshotOf(files);
        await snapshot.resolve(ROOT);
        expect(await snapshot.exists(ROOT.resolve('package.json'))).to.equal(true);
    });

    it('a detection of a single app needs a handful of round trips, not one per file it looks for', async () => {
        const files = new CountingFileService({
            'package.json': JSON.stringify({ name: 'app', scripts: { dev: 'vite' }, devDependencies: { vite: '6' } }),
            'package-lock.json': '{}',
            '.git/HEAD': '',
            'node_modules/.bin/vite': '',
        });
        const descriptor = await detectorOf(files).detect(ROOT);
        expect(descriptor?.kind).to.equal('node-vite');
        expect(descriptor?.nodeModulesPresent).to.equal(true);
        expect(files.roundTrips).to.be.at.most(5);
    });

    it('the round trips of a detection do not grow with the folders of a workspace, or of a project without an app', async () => {
        const roundTrips = async (folders: number, workspace: boolean): Promise<number> => {
            const content: Record<string, string> = { 'README.md': '', '.git/HEAD': '' };
            for (let index = 0; index < folders; index++) {
                content[workspace ? `packages/lib-${index}/package.json` : `folder-${index}/notes.txt`] = '{"scripts":{"build":"tsc"}}';
            }
            if (workspace) {
                content['package.json'] = '{"workspaces":["apps/*","packages/*"]}';
                content['apps/web/package.json'] = '{"name":"web","scripts":{"dev":"vite"},"dependencies":{"vite":"6"}}';
            }
            const files = new CountingFileService(content);
            const descriptor = await detectorOf(files).detect(ROOT);
            expect(descriptor?.apps.map(app => app.name)).to.deep.equal(workspace ? ['web'] : undefined);
            return files.roundTrips;
        };
        expect(await roundTrips(16, true)).to.equal(await roundTrips(4, true));
        expect(await roundTrips(16, false)).to.equal(await roundTrips(4, false));
    });

    it('a later detection sees what changed since', async () => {
        const files = new CountingFileService({ 'package.json': '{"name":"app","scripts":{"dev":"vite"},"devDependencies":{"vite":"6"}}' });
        const detector = detectorOf(files);
        expect((await detector.detect(ROOT))?.nodeModulesPresent).to.equal(false);
        files.files['node_modules/.bin/vite'] = '';
        expect((await detector.detect(ROOT))?.nodeModulesPresent).to.equal(true);
    });
});
