// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import JSZip from 'jszip';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as tar from 'tar-stream';
import { Container, ContainerModule } from '@theia/core/shared/inversify';
import { ArchiveExtractor, ArchiveExtractorImpl } from '@theia/filesystem/lib/node/archive/archive-extractor';
import { QaapArchiveExtractor } from './qaap-archive-extractor';
import { bindQaapArchiveExtractor } from './qaap-archive-extractor-bindings';

async function createTar(): Promise<Buffer> {
    const pack = tar.pack();
    const chunks: Buffer[] = [];
    const archive = new Promise<Buffer>((resolve, reject) => {
        pack.on('data', chunk => chunks.push(Buffer.from(chunk as Buffer)));
        pack.on('error', reject);
        pack.on('end', () => resolve(Buffer.concat(chunks)));
    });
    pack.entry({ name: 'regular.txt', type: 'file' }, 'regular');
    pack.entry({ name: 'internal-symlink', type: 'symlink', linkname: 'regular.txt' }, '');
    pack.entry({ name: 'internal-hardlink', type: 'link', linkname: 'regular.txt' }, '');
    pack.finalize();
    return archive;
}

describe('QaapArchiveExtractor', () => {

    let workspace: string;
    let extractor: ArchiveExtractor;

    beforeEach(async () => {
        workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'qaap-archive-service-'));
        extractor = new QaapArchiveExtractor();
    });

    afterEach(async () => {
        await fs.rm(workspace, { recursive: true, force: true });
    });

    it('implements Theia 1.78 extract and readFiles contracts', async () => {
        const zip = new JSZip();
        zip.file('extension/package.json', '{"name":"safe"}');
        zip.file('extension/README.md', 'readme');
        const archive = await zip.generateAsync({ type: 'nodebuffer' });

        const files = await extractor.readFiles(archive, { filter: entryPath => entryPath.endsWith('package.json') });
        expect(files.map(file => [file.path, file.data.toString('utf8')])).to.deep.equal([
            ['extension/package.json', '{"name":"safe"}'],
        ]);

        const entries = await extractor.extract(archive, path.join(workspace, 'out'));
        expect(entries.map(entry => `${entry.type}:${entry.path}`)).to.deep.equal([
            'directory:extension',
            'file:extension/package.json',
            'file:extension/README.md',
        ]);
        expect(await fs.readFile(path.join(workspace, 'out/extension/README.md'), 'utf8')).to.equal('readme');
    });

    it('binds one Qaap extractor as Theia ArchiveExtractor', () => {
        const container = new Container();
        container.load(new ContainerModule((bind, _unbind, isBound, rebind) => {
            bind(ArchiveExtractor).toConstantValue(new ArchiveExtractorImpl());
            bindQaapArchiveExtractor(bind, isBound, rebind);
            bindQaapArchiveExtractor(bind, isBound, rebind);
        }));

        expect(container.get(ArchiveExtractor)).to.be.instanceOf(QaapArchiveExtractor);
        expect(container.getAll(QaapArchiveExtractor)).to.have.length(1);
    });

    it('keeps Qaap entry count limits on Theia service calls', async () => {
        const zip = new JSZip();
        for (let index = 0; index <= 10_000; index++) {
            zip.file(`entry-${index}.txt`, '');
        }

        let error: unknown;
        try {
            await extractor.readFiles(await zip.generateAsync({ type: 'nodebuffer' }));
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.match(/more than 10000 entries/);
    });

    it('keeps path traversal protection on Theia service calls', async () => {
        const zip = new JSZip();
        zip.file('../escape.txt', 'outside');
        const destination = path.join(workspace, 'out');

        let error: unknown;
        try {
            await extractor.extract(await zip.generateAsync({ type: 'nodebuffer' }), destination, { format: 'zip' });
        } catch (caught) {
            error = caught;
        }
        expect(error).to.be.instanceOf(Error);
        const escaped = await fs.access(path.join(workspace, 'escape.txt')).then(() => true, () => false);
        expect(escaped).to.equal(false);
    });

    it('does not write or return internal TAR links', async () => {
        const destination = path.join(workspace, 'tar-out');
        const entries = await extractor.extract(await createTar(), destination, { format: 'tar' });

        expect(entries.map(entry => `${entry.type}:${entry.path}`)).to.deep.equal(['file:regular.txt']);
        expect(await fs.readFile(path.join(destination, 'regular.txt'), 'utf8')).to.equal('regular');
        expect(await fs.lstat(path.join(destination, 'internal-symlink')).then(() => true, () => false)).to.equal(false);
        expect(await fs.lstat(path.join(destination, 'internal-hardlink')).then(() => true, () => false)).to.equal(false);
    });
});
