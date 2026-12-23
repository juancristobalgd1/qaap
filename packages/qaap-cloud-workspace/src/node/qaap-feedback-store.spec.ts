// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapFeedbackRateLimitError, QaapFeedbackStore } from './qaap-feedback-store';

const HOUR = 60 * 60 * 1000;

class TestStore extends QaapFeedbackStore {
    constructor(protected readonly dbPath: string, protected readonly cap?: number) {
        super();
    }
    protected override resolveDatabasePath(): string {
        return this.dbPath;
    }
    protected override maxStoredEntries(): number {
        return this.cap ?? super.maxStoredEntries();
    }
}

describe('QaapFeedbackStore', function (): void {
    this.timeout(10_000);

    let tempDir: string;
    let dbPath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-feedback-'));
        dbPath = path.join(tempDir, 'feedback.sqlite');
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tempDir);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const newEntry = (login: string, text = 'hello'): { login: string; kind: 'problem'; text: string; context: {}; source: 'web' } =>
        ({ login, kind: 'problem', text, context: {}, source: 'web' });

    it('stores the author it is given and trims the text', () => {
        const store = new TestStore(dbPath);
        const entry = store.create(newEntry('Ada', '  spaced out \n'), 1000);
        expect(entry.login).to.equal('Ada');
        expect(entry.text).to.equal('spaced out');
        expect(entry.createdAt).to.equal(1000);
        expect(entry.doneAt).to.equal(undefined);
        expect(store.get(entry.id)).to.deep.equal(entry);
    });

    it('lists the newest entries first', () => {
        const store = new TestStore(dbPath);
        const older = store.create(newEntry('ada', 'old'), 1000);
        const newer = store.create(newEntry('bob', 'new'), 2000);
        expect(store.list().map(entry => entry.id)).to.deep.equal([newer.id, older.id]);
    });

    it('allows ten messages per login per hour and refuses the eleventh with a typed error', () => {
        const store = new TestStore(dbPath);
        for (let i = 0; i < 10; i++) {
            store.create(newEntry('ada'), 10_000 + i);
        }
        expect(() => store.create(newEntry('Ada'), 20_000)).to.throw(QaapFeedbackRateLimitError);
        // Another login is not affected.
        expect(() => store.create(newEntry('bob'), 20_000)).to.not.throw();
    });

    it('lets a login send again once its messages are older than an hour', () => {
        const store = new TestStore(dbPath);
        for (let i = 0; i < 10; i++) {
            store.create(newEntry('ada'), 1000 + i);
        }
        expect(() => store.create(newEntry('ada'), 1000 + HOUR + 1000)).to.not.throw();
    });

    it('marks an entry done and open again, and reports unknown ids as undefined', () => {
        const store = new TestStore(dbPath);
        const entry = store.create(newEntry('ada'), 1000);
        const done = store.setDone(entry.id, true, 5000);
        expect(done?.doneAt).to.equal(5000);
        expect(store.setDone(entry.id, false)?.doneAt).to.equal(undefined);
        expect(store.setDone('missing', true)).to.equal(undefined);
    });

    it('keeps at most the cap, dropping the oldest done entries before any open one', () => {
        const store = new TestStore(dbPath, 3);
        const doneOld = store.create(newEntry('a'), 1000);
        store.setDone(doneOld.id, true, 1500);
        const openOld = store.create(newEntry('b'), 2000);
        const openNew = store.create(newEntry('c'), 3000);
        // Fourth entry: the done one goes first, even though it is not the oldest open one.
        const latest = store.create(newEntry('d'), 4000);
        const ids = store.list().map(entry => entry.id);
        expect(ids).to.have.lengthOf(3);
        expect(ids).to.not.include(doneOld.id);
        expect(ids).to.include.members([openOld.id, openNew.id, latest.id]);
    });

    it('drops the oldest open entries once nothing is done', () => {
        const store = new TestStore(dbPath, 2);
        const first = store.create(newEntry('a'), 1000);
        const second = store.create(newEntry('b'), 2000);
        const third = store.create(newEntry('c'), 3000);
        const ids = store.list().map(entry => entry.id);
        expect(ids).to.deep.equal([third.id, second.id]);
        expect(ids).to.not.include(first.id);
    });
});
