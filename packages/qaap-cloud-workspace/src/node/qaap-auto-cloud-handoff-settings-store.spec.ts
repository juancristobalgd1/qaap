// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';

/** An in-memory stand-in for the settings key of the SQLite store, that can be made to fail. */
class FakeSettingsDatabase {
    value: unknown;
    failRead = false;
    writes: unknown[] = [];

    get<T>(): T | undefined {
        if (this.failRead) {
            throw new Error('database is locked');
        }
        return this.value as T | undefined;
    }

    set(_key: string, value: unknown): void {
        this.writes.push(value);
        this.value = value;
    }
}

class TestSettingsStore extends QaapAutoCloudHandoffSettingsStore {
    constructor(readonly database: FakeSettingsDatabase) {
        super();
    }

    protected override getSqliteStore(): QaapSqliteStore {
        return this.database as unknown as QaapSqliteStore;
    }
}

describe('QaapAutoCloudHandoffSettingsStore (the desktop switches)', function (): void {

    let database: FakeSettingsDatabase;
    let store: TestSettingsStore;

    beforeEach(() => {
        database = new FakeSettingsDatabase();
        store = new TestSettingsStore(database);
    });

    it('an absent value is the defaults: automatic handoff off, remote tasks accepted', () => {
        expect(store.get()).to.deep.equal({ enabled: false, acceptRemoteTasks: true });
    });

    it('a read that fails fails closed: remote tasks are refused and automatic handoff stays off', () => {
        database.value = { enabled: true, acceptRemoteTasks: true };
        database.failRead = true;
        expect(store.get()).to.deep.equal({ enabled: false, acceptRemoteTasks: false });
    });

    it('a set after a failed read throws and writes nothing, so the fallback is never stored as a choice', () => {
        database.failRead = true;
        expect(() => store.set({ enabled: true })).to.throw(/database is locked/);
        expect(database.writes).to.deep.equal([]);
    });

    it('a set on a readable store keeps the switch that was not given', () => {
        database.value = { enabled: true, acceptRemoteTasks: false };
        expect(store.set({ enabled: false })).to.deep.equal({ enabled: false, acceptRemoteTasks: false });
        expect(database.writes).to.deep.equal([{ enabled: false, acceptRemoteTasks: false }]);
    });
});
