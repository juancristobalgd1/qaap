// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_AGENT_OFFICE_MAX_BYTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { rejects } from 'assert';
import { listProjectFiles, officeRevision, QAAP_PROJECT_TABLE, readProjectTable, resolveQaapAgentOfficeFile, saveOfficeWorkbook } from './qaap-agent-office-file';

describe('resolveQaapAgentOfficeFile', () => {
    let root: string;
    let outside: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-office-file-'));
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-office-file-out-'));
        fs.writeFileSync(path.join(root, 'report.pdf'), '%PDF-1.4');
        fs.writeFileSync(path.join(root, 'plain.txt'), 'text');
        fs.writeFileSync(path.join(outside, 'secret.pdf'), 'SECRET');
        fs.mkdirSync(path.join(root, 'folder.pdf'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    it('creates exclusively and lets only one competing save publish against a revision', async () => {
        const bytes = Buffer.alloc(40);
        bytes.writeUInt32LE(0x04034b50);
        const first = await saveOfficeWorkbook(root, 'book.xlsx', bytes, '*');
        await rejects(saveOfficeWorkbook(root, 'book.xlsx', bytes, '*'), { code: 'conflict' });
        const attempts = await Promise.allSettled([1, 2].map(value =>
            saveOfficeWorkbook(root, 'book.xlsx', Buffer.concat([bytes, Buffer.from([value])]), first)));
        expect(attempts.filter(result => result.status === 'fulfilled')).to.have.lengthOf(1);
        await rejects(saveOfficeWorkbook(root, 'book.xlsx', bytes, first), { code: 'conflict' });
        expect(fs.readFileSync(path.join(root, 'book.xlsx'))).to.have.lengthOf(41);
        expect(fs.readdirSync(root).filter(name => name.endsWith('.tmp'))).to.deep.equal([]);
    });

    it('gives a new workbook the permissions of any other new file, and keeps those of an existing one', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const bytes = Buffer.alloc(40);
        bytes.writeUInt32LE(0x04034b50);
        const mode = (name: string): number => fs.statSync(path.join(root, name)).mode & 0o777;
        await saveOfficeWorkbook(root, 'book.xlsx', bytes, '*');
        expect(mode('book.xlsx')).to.equal(mode('plain.txt'));
        fs.chmodSync(path.join(root, 'book.xlsx'), 0o640);
        await saveOfficeWorkbook(root, 'book.xlsx', bytes, officeRevision(fs.statSync(path.join(root, 'book.xlsx'))));
        expect(mode('book.xlsx')).to.equal(0o640);
    });

    it('lists and reads the data files of the project only', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.mkdirSync(path.join(root, 'data', 'deep'), { recursive: true });
        fs.mkdirSync(path.join(root, 'node_modules'));
        for (const file of ['top.csv', 'data/sales.tsv', 'data/deep/no.csv', 'node_modules/no.csv', '.no.csv']) {
            fs.writeFileSync(path.join(root, file), 'a,b\n');
        }
        fs.writeFileSync(path.join(outside, 'secret.csv'), 'SECRET');
        fs.symlinkSync(path.join(outside, 'secret.csv'), path.join(root, 'link.csv'));
        expect(listProjectFiles(root, QAAP_PROJECT_TABLE)).to.deep.equal(['data/sales.tsv', 'top.csv']);
        expect(readProjectTable(root, 'data/sales.tsv')).to.equal('a,b\n');
        for (const file of ['link.csv', '../x.csv', 'plain.txt', 'missing.csv', '']) {
            expect(() => readProjectTable(root, file), file).to.throw();
        }
    });

    it('never saves to a symlink, another format or an escaped project path', async function () {
        const bytes = Buffer.alloc(40);
        bytes.writeUInt32LE(0x04034b50);
        for (const name of ['../test.xlsx', 'report.pdf', 'report.txt']) {
            await rejects(saveOfficeWorkbook(root, name, bytes, '*'), { code: 'invalid-request' });
        }
        if (process.platform !== 'win32') {
            fs.symlinkSync(outside, path.join(root, 'link'));
            await rejects(saveOfficeWorkbook(root, 'link/test.xlsx', bytes, '*'), { code: 'forbidden' });
            expect(fs.existsSync(path.join(outside, 'test.xlsx'))).to.equal(false);
        }
    });

    it('resolves a regular office file inside the root, with its size and viewer', () => {
        const resolved = resolveQaapAgentOfficeFile(root, 'report.pdf');
        expect(resolved).to.deep.include({ ok: true, size: 8, app: 'pdf' });
        expect(fs.realpathSync(path.join(root, 'report.pdf'))).to.equal((resolved as { absolutePath: string }).absolutePath);
    });

    it('accepts a symlink that stays inside the root, and resolves it to its real location', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.symlinkSync(path.join(root, 'report.pdf'), path.join(root, 'alias.pdf'));
        const resolved = resolveQaapAgentOfficeFile(root, 'alias.pdf');
        expect(resolved.ok).to.equal(true);
        expect((resolved as { absolutePath: string }).absolutePath).to.equal(fs.realpathSync(path.join(root, 'report.pdf')));
    });

    it('refuses a symlink that leaves the root, even when its name looks inside', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.symlinkSync(path.join(outside, 'secret.pdf'), path.join(root, 'link.pdf'));
        const resolved = resolveQaapAgentOfficeFile(root, 'link.pdf');
        expect(resolved).to.deep.include({ ok: false, refusal: 'forbidden' });
    });

    it('refuses a symlink whose real target has another office kind', function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        fs.symlinkSync(path.join(root, 'plain.txt'), path.join(root, 'fake.pdf'));
        expect(resolveQaapAgentOfficeFile(root, 'fake.pdf')).to.deep.include({ ok: false, refusal: 'forbidden' });
    });

    it('refuses a directory named like an office file, and a missing file', () => {
        expect(resolveQaapAgentOfficeFile(root, 'folder.pdf')).to.deep.include({ ok: false, refusal: 'not-found' });
        expect(resolveQaapAgentOfficeFile(root, 'missing.pdf')).to.deep.include({ ok: false, refusal: 'not-found' });
    });

    it('refuses a file larger than the size cap, and the default cap is 48 MB', () => {
        expect(resolveQaapAgentOfficeFile(root, 'report.pdf', 7)).to.deep.include({ ok: false, refusal: 'too-large' });
        expect(resolveQaapAgentOfficeFile(root, 'report.pdf', 8).ok).to.equal(true);
        expect(QAAP_AGENT_OFFICE_MAX_BYTES).to.equal(48 * 1024 * 1024);
    });

    it('refuses malformed paths before touching the disk', () => {
        expect(resolveQaapAgentOfficeFile(root, '../report.pdf')).to.deep.include({ ok: false, refusal: 'invalid-request' });
        expect(resolveQaapAgentOfficeFile(root, undefined)).to.deep.include({ ok: false, refusal: 'invalid-request' });
        expect(resolveQaapAgentOfficeFile(root, 'plain.txt')).to.deep.include({ ok: false, refusal: 'invalid-request' });
    });

    it('answers not-found when the project folder itself is gone', () => {
        expect(resolveQaapAgentOfficeFile(path.join(root, 'gone'), 'report.pdf')).to.deep.include({ ok: false, refusal: 'not-found' });
    });

    it('does not mistake a file whose name starts with two dots for an escape', () => {
        fs.writeFileSync(path.join(root, '..notes.pdf'), '%PDF');
        expect(resolveQaapAgentOfficeFile(root, '..notes.pdf').ok).to.equal(true);
    });
});
