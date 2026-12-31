// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapWorkflowRunStatus } from '../common/qaap-workflow-run';
import { buildImplementThenReviewWorkflow } from '../common/qaap-workflow-ir';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPersistedWorkflowRun, QaapWorkflowRunStore } from './qaap-workflow-run-store';

class TestStore extends QaapWorkflowRunStore {
    cloneCalls = 0;
    constructor(protected readonly testDirectory: string) { super(); }
    initialize(): void { this.init(); }
    seed(record: QaapPersistedWorkflowRun): void { this.records.set(record.run.id, record); }
    clearRecords(): void { this.records.clear(); }
    protected override storeDirectory(): string { return this.testDirectory; }
    protected override clone(record: QaapPersistedWorkflowRun): QaapPersistedWorkflowRun {
        this.cloneCalls++;
        return super.clone(record);
    }
}

describe('QaapWorkflowRunStore.listUnfinished', function (): void {
    // Real SQLite and temp files on a slow disk (Windows runners); checks contents, not speed.
    this.timeout(30_000);
    let directory: string;
    let store: TestStore;
    let template: QaapPersistedWorkflowRun;

    beforeEach(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-workflow-unfinished-'));
        store = new TestStore(directory);
        store.initialize();
        const started = await store.start(buildImplementThenReviewWorkflow(), {
            cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' },
        });
        template = started.record;
        store.clearRecords();
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function seed(id: string, owner: string, status: QaapWorkflowRunStatus, updatedAt: number): void {
        store.seed({ ...template, ownerLogin: owner, updatedAt, run: { ...template.run, id, status } });
    }

    function ids(runs: QaapPersistedWorkflowRun[]): string[] {
        return runs.map(run => run.run.id);
    }

    it('returns only the owner\'s running and awaiting-human runs, newest first, for any login casing', () => {
        seed('ada-running', 'ada', 'running', 10);
        seed('ada-human', 'ada', 'awaiting-human', 30);
        seed('ada-done', 'ada', 'succeeded', 40);
        seed('ada-failed', 'ada', 'failed', 50);
        seed('ada-budget', 'ada', 'budget-exhausted', 60);
        seed('bob-running', 'bob', 'running', 70);

        expect(ids(store.listUnfinished('Ada'))).to.deep.equal(['ada-human', 'ada-running']);
        expect(ids(store.listUnfinished('  ADA '))).to.deep.equal(['ada-human', 'ada-running']);
        expect(ids(store.listUnfinished('bob'))).to.deep.equal(['bob-running']);
        expect(store.listUnfinished('carol')).to.deep.equal([]);
    });

    it('keeps anonymous runs apart from named tenants, while the all-tenant list still sees both', () => {
        seed('anonymous-running', '', 'running', 20);
        seed('ada-running', 'ada', 'running', 10);

        expect(ids(store.listUnfinished())).to.deep.equal(['anonymous-running']);
        expect(ids(store.listUnfinished('ada'))).to.deep.equal(['ada-running']);
        expect(ids(store.listAllUnfinished())).to.deep.equal(['anonymous-running', 'ada-running']);
    });

    it('returns independent copies that do not change the stored runs', () => {
        seed('ada-running', 'ada', 'running', 10);

        const [first] = store.listUnfinished('ada');
        Object.assign(first.run, { status: 'succeeded' });

        expect(store.listUnfinished('ada').map(run => run.run.status)).to.deep.equal(['running']);
        expect(store.get('ada', 'ada-running')?.run.status).to.equal('running');
    });

    it('copies only the unfinished runs it returns, not the finished history of the owner', () => {
        for (let index = 0; index < 20; index++) {
            seed(`ada-done-${index}`, 'ada', 'succeeded', index);
        }
        seed('ada-running-1', 'ada', 'running', 100);
        seed('ada-human', 'ada', 'awaiting-human', 200);
        seed('ada-running-2', 'ada', 'running', 300);

        store.cloneCalls = 0;
        const unfinished = store.listUnfinished('ada');

        expect(ids(unfinished)).to.deep.equal(['ada-running-2', 'ada-human', 'ada-running-1']);
        expect(store.cloneCalls).to.equal(3);
    });
});
