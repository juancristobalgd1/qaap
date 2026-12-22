// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';

class TestStore extends QaapGitPreferencesStore {
    constructor(protected readonly dbPath: string) {
        super();
    }
    protected override resolveDatabasePath(): string {
        return this.dbPath;
    }
}

/** A store whose database cannot be opened at all. */
class UnreadableStore extends TestStore {
    protected override getStore(): never {
        throw new Error('database locked');
    }
}

describe('QaapGitPreferencesStore', function (): void {
    this.timeout(10_000);

    let tempDir: string;
    let dbPath: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-prefs-'));
        dbPath = path.join(tempDir, 'git-preferences.sqlite');
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tempDir);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('has no preferences by default', () => {
        const store = new TestStore(dbPath);
        expect(store.get('ada')).to.deep.equal({});
        expect(store.read(undefined)).to.deep.equal({});
    });

    it('stores and returns the fields, and null clears one', () => {
        const store = new TestStore(dbPath);
        expect(store.update('ada', { pullRequestMode: 'draft', autofixByDefault: false })).to.deep.equal({
            pullRequestMode: 'draft',
            autofixByDefault: false,
        });
        expect(store.update('ada', { pullRequestMode: null })).to.deep.equal({ autofixByDefault: false });
        expect(store.get('ada')).to.deep.equal({ autofixByDefault: false });
    });

    it('isolates the preferences of two logins', () => {
        const store = new TestStore(dbPath);
        store.update('ada', { pullRequestMode: 'draft', worktreeRetentionDays: 30 });
        expect(store.get('grace')).to.deep.equal({});
        store.update('grace', { autofixByDefault: false });
        expect(store.get('ada')).to.deep.equal({ pullRequestMode: 'draft', worktreeRetentionDays: 30 });
        expect(store.get('grace')).to.deep.equal({ autofixByDefault: false });
    });

    it('keeps the local (no login) record apart from every login', () => {
        const store = new TestStore(dbPath);
        store.update(undefined, { commitAuthorName: 'Local', commitAuthorEmail: 'local@example.com' });
        expect(store.get('ada')).to.deep.equal({});
        expect(store.get(undefined)).to.deep.equal({ commitAuthorName: 'Local', commitAuthorEmail: 'local@example.com' });
    });

    it('persists across store instances', () => {
        new TestStore(dbPath).update('ada', { worktreeRetentionDays: 14 });
        expect(new TestStore(dbPath).get('ada')).to.deep.equal({ worktreeRetentionDays: 14 });
    });

    it('lists the worktree retention of every user that chose one, for the GC', () => {
        const store = new TestStore(dbPath);
        store.update('ada', { worktreeRetentionDays: 30 });
        store.update('grace', { pullRequestMode: 'draft' });
        store.update(undefined, { worktreeRetentionDays: 0 });
        expect(store.worktreeRetentionEntries()).to.have.deep.members([
            { login: 'ada', days: 30 },
            { login: undefined, days: 0 },
        ]);
    });

    it('does not hide a read failure from the GC: the GC must see it and skip deleting', () => {
        const store = new UnreadableStore(dbPath);
        expect(store.get('ada')).to.deep.equal({});
        expect(() => store.worktreeRetentionEntries()).to.throw('database locked');
    });
});
