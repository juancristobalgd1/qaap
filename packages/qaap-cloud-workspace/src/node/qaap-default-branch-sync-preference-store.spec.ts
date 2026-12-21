// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { effectiveDefaultBranchAutoSync } from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { QaapDefaultBranchSyncPreferenceStore } from './qaap-default-branch-sync-preference-store';

class TestStore extends QaapDefaultBranchSyncPreferenceStore {
    constructor(protected readonly dbPath: string) {
        super();
    }
    protected override resolveDatabasePath(): string {
        return this.dbPath;
    }
}

describe('QaapDefaultBranchSyncPreferenceStore', function (): void {
    this.timeout(10_000);

    let tempDir: string;
    let store: TestStore;
    const project = { cwd: '/work/app', label: 'acme/app' };

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dbs-prefs-'));
        store = new TestStore(path.join(tempDir, 'dbs.sqlite'));
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(tempDir);
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('keeps all projects up to date by default', () => {
        expect(store.getAutoSyncAll('u')).to.equal(true);
        expect(store.getAutoSyncAll(undefined)).to.equal(true);
    });

    it('stores the global switch per user', () => {
        store.setAutoSyncAll('u', false);
        expect(store.getAutoSyncAll('u')).to.equal(false);
        expect(store.getAutoSyncAll('other')).to.equal(true);
        store.setAutoSyncAll('u', true);
        expect(store.getAutoSyncAll('u')).to.equal(true);
    });

    it('never lists the reserved global key as a project', () => {
        store.setAutoSyncAll('u', false);
        expect(store.list('u')).to.deep.equal([]);
        store.update('u', 'github:acme/app', project, { autoSync: true });
        expect(store.list('u').map(entry => entry.projectKey)).to.deep.equal(['github:acme/app']);
    });

    it('lets the project override win and reset removes it', () => {
        store.setAutoSyncAll('u', true);
        const overridden = store.update('u', 'github:acme/app', project, { autoSync: false });
        expect(effectiveDefaultBranchAutoSync(overridden, store.getAutoSyncAll('u'))).to.equal(false);
        const reset = store.update('u', 'github:acme/app', project, { resetAutoSync: true });
        expect(reset.autoSync).to.equal(undefined);
        expect(effectiveDefaultBranchAutoSync(reset, store.getAutoSyncAll('u'))).to.equal(true);
        expect(store.get('u', 'github:acme/app').autoSync).to.equal(undefined);
        expect(store.list('u')[0].autoSync).to.equal(undefined);
    });

    it('keeps the snooze when the override is reset', () => {
        store.update('u', 'github:acme/app', project, { autoSync: true, snoozedUntil: 123 });
        const reset = store.update('u', 'github:acme/app', project, { resetAutoSync: true });
        expect(reset).to.deep.equal({ snoozedUntil: 123 });
    });
});
