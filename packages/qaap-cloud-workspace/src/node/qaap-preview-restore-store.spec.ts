// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import {
    QAAP_PREVIEW_RESTORE_FILE_NAME,
    QaapPreviewRestoreEntry,
    QaapPreviewRestoreStore,
    resolveQaapPreviewRestoreStorePath,
} from './qaap-preview-restore-store';

class TempQaapPreviewRestoreStore extends QaapPreviewRestoreStore {
    constructor(protected readonly file: string) {
        super();
    }

    protected override storePath(): string {
        return this.file;
    }
}

function entry(previewId: string, port: number = 4100): QaapPreviewRestoreEntry {
    return {
        previewId,
        ownerLogin: 'alice',
        root: '/work/app',
        port,
        cwd: '/work/app',
        command: 'npm',
        args: ['run', 'dev'],
        savedAt: 1000,
    };
}

describe('QaapPreviewRestoreStore', () => {
    let dir: string;
    let file: string;
    let store: QaapPreviewRestoreStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-restore-store-'));
        file = path.join(dir, 'nested', QAAP_PREVIEW_RESTORE_FILE_NAME);
        store = new TempQaapPreviewRestoreStore(file);
    });

    afterEach(() => {
        sinon.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reads as empty when the file is missing', () => {
        expect(store.load()).to.deep.equal([]);
        expect(store.get('p1')).to.equal(undefined);
    });

    it('round-trips entries, creating the directory, and replaces by previewId', () => {
        store.save(entry('p1', 4100));
        store.save(entry('p2', 4200));
        store.save(entry('p1', 4300));

        const loaded = store.load();
        expect(loaded.map(candidate => candidate.previewId).sort()).to.deep.equal(['p1', 'p2']);
        expect(store.get('p1')?.port).to.equal(4300);
        expect(store.get('p2')?.args).to.deep.equal(['run', 'dev']);
    });

    it('ignores an extraEnv written by an older build: it is never read back', () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [{ ...entry('legacy'), extraEnv: { TOKEN: 'secret' } }] }));

        const loaded = store.load();

        expect(loaded.map(candidate => candidate.previewId)).to.deep.equal(['legacy']);
        expect(loaded[0]).to.not.have.property('extraEnv');
    });

    it('writes the file owner-only', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        store.save(entry('p1'));
        expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
    });

    it('tolerates a corrupt file: reads empty, then a save rewrites it', () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{ not json');
        const warn = sinon.stub(console, 'warn');

        expect(store.load()).to.deep.equal([]);
        store.save(entry('p1'));

        expect(store.get('p1')?.port).to.equal(4100);
        expect(warn.called).to.equal(true);
    });

    it('drops malformed entries and keeps the valid ones', () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({
            version: 1,
            entries: [
                entry('good'),
                { ...entry('bad-port'), port: 0 },
                { ...entry('bad-args'), args: ['ok', 3] },
                'not-an-entry',
            ],
        }));

        expect(store.load().map(candidate => candidate.previewId)).to.deep.equal(['good']);
    });

    it('ignores a file with an unknown version', () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ version: 2, entries: [entry('p1')] }));

        expect(store.load()).to.deep.equal([]);
    });

    it('removes one entry and reports whether it was present', () => {
        store.save(entry('p1'));
        store.save(entry('p2'));

        expect(store.remove('p1')).to.equal(true);
        expect(store.remove('p1')).to.equal(false);
        expect(store.load().map(candidate => candidate.previewId)).to.deep.equal(['p2']);
    });

    it('prunes entries that the predicate rejects', () => {
        store.save({ ...entry('old'), savedAt: 1 });
        store.save({ ...entry('fresh'), savedAt: 10_000 });

        expect(store.prune(candidate => candidate.savedAt >= 5_000)).to.equal(1);
        expect(store.load().map(candidate => candidate.previewId)).to.deep.equal(['fresh']);
    });
});

describe('resolveQaapPreviewRestoreStorePath', () => {
    it('sits next to the registry file named by QAAP_PREVIEW_REGISTRY_PATH', () => {
        expect(resolveQaapPreviewRestoreStorePath({ QAAP_PREVIEW_REGISTRY_PATH: '/srv/state/dev-previews.json' } as NodeJS.ProcessEnv))
            .to.equal(path.join('/srv/state', QAAP_PREVIEW_RESTORE_FILE_NAME));
    });

    it('uses the production registry directory under NODE_ENV=production', () => {
        expect(resolveQaapPreviewRestoreStorePath({ NODE_ENV: 'production' } as NodeJS.ProcessEnv))
            .to.equal(path.join('/workspace/.qaap', QAAP_PREVIEW_RESTORE_FILE_NAME));
    });
});
