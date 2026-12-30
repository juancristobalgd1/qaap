// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildImplementThenReviewWorkflow, type QaapWorkflowDef } from '../common/qaap-workflow-ir';
import {
    QAAP_WORKFLOW_DISPATCH_CLAIM_LEASE_MS,
    QaapWorkflowRunRequestError,
    QaapWorkflowRunStore,
} from './qaap-workflow-run-store';
import { QaapSqliteConnectionRegistry, QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';

class TestStore extends QaapWorkflowRunStore {
    protected testNow: number | undefined;
    constructor(protected readonly testDirectory: string) { super(); }
    initialize(): void { this.init(); }
    setNow(now: number): void { this.testNow = now; }
    sqlite(): QaapSqliteStore { return this.getSqliteStore(); }
    protected override storeDirectory(): string { return this.testDirectory; }
    protected override now(): number { return this.testNow ?? super.now(); }
}

describe('QaapWorkflowRunStore', function (): void {
    // Real SQLite and temp files on a slow disk (Windows runners); checks contents, not speed.
    this.timeout(30_000);
    let directory: string;
    let store: TestStore;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-workflow-runs-'));
        store = new TestStore(directory);
        store.initialize();
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(directory);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('starts a run and returns the entry node to dispatch', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'Ada', inputs: { task: 'fix the login bug' } });
        expect(started.dispatch).to.deep.equal(['implement']);
        expect(started.record.run.status).to.equal('running');
        expect(started.record.ownerLogin).to.equal('ada');
    });

    it('serializes durable dispatch claims and attaches the winner exactly once', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), {
            cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' },
        });
        const runId = started.record.run.id;

        const [winner, replay] = await Promise.all([
            store.claimDispatch('ada', runId, 'implement', 1, 'agent', 'claim-a'),
            store.claimDispatch('ada', runId, 'implement', 1, 'agent', 'claim-b'),
        ]);

        expect(winner).to.deep.equal({ status: 'claimed' });
        expect(replay).to.deep.equal({ status: 'pending', claimId: 'claim-a' });
        expect(store.get('ada', runId)?.dispatchClaims.implement).to.deep.include({
            visit: 1, kind: 'agent', claimId: 'claim-a',
        });

        await store.completeDispatchClaim('ada', runId, 'implement', 1, 'agent', 'claim-a', 'task-1');
        const attachedReplay = await store.claimDispatch('ada', runId, 'implement', 1, 'agent', 'claim-c');
        expect(attachedReplay).to.deep.equal({ status: 'attached', externalId: 'task-1' });
        expect(store.get('ada', runId)?.dispatchClaims).to.deep.equal({});
        expect(store.findByExternalId('task-1')?.nodeId).to.equal('implement');

        // Dispatcher attaches after the port returns. Repeating the exact attachment is a no-op,
        // while replacing the winner with another process is rejected.
        await store.attachDispatch('ada', runId, 'implement', 'agent', 'task-1');
        await store.attachDispatch('ada', runId, 'implement', 'agent', 'task-2').then(
            () => expect.fail('expected a conflicting attachment to be rejected'),
            error => expect(error).to.be.instanceOf(QaapWorkflowRunRequestError),
        );
    });

    it('persists a pending dispatch claim across a store restart', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), {
            cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' },
        });
        await store.claimDispatch('ada', started.record.run.id, 'implement', 1, 'agent', 'claim-a');

        const restored = new TestStore(directory);
        restored.initialize();

        expect(restored.get('ada', started.record.run.id)?.dispatchClaims.implement).to.deep.include({
            visit: 1, claimId: 'claim-a', kind: 'agent',
        });
    });

    it('lets one caller steal an expired claim and rejects the dead owner attachment', async () => {
        store.setNow(1_000);
        const started = await store.start(buildImplementThenReviewWorkflow(), {
            cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' },
        });
        const runId = started.record.run.id;
        await store.claimDispatch('ada', runId, 'implement', 1, 'agent', 'dead-owner');
        store.setNow(1_000 + QAAP_WORKFLOW_DISPATCH_CLAIM_LEASE_MS);

        const stolen = await store.claimDispatch('ada', runId, 'implement', 1, 'agent', 'replacement');

        expect(stolen).to.deep.equal({ status: 'claimed' });
        expect(store.get('ada', runId)?.dispatchClaims.implement.claimId).to.equal('replacement');
        await store.completeDispatchClaim('ada', runId, 'implement', 1, 'agent', 'dead-owner', 'task-dead').then(
            () => expect.fail('expected the expired owner to lose attachment rights'),
            error => expect(error).to.be.instanceOf(QaapWorkflowRunRequestError),
        );
        await store.completeDispatchClaim('ada', runId, 'implement', 1, 'agent', 'replacement', 'task-live');
        expect(store.get('ada', runId)?.dispatched.implement.externalId).to.equal('task-live');
    });

    it('rejects an invalid definition before persisting anything', async () => {
        const invalid: QaapWorkflowDef = {
            id: 'bad', version: 1, name: 'Bad', entry: 'missing', nodes: [], edges: [],
        };
        await store.start(invalid, { cwd: '/repo', ownerLogin: 'ada' }).then(
            () => expect.fail('expected the invalid definition to be rejected'),
            error => expect(error).to.be.instanceOf(QaapWorkflowRunRequestError),
        );
        expect(store.list('ada')).to.deep.equal([]);
    });

    it('advances the run across reports and records the emitted binding', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        const id = started.record.run.id;
        expect((await store.report('ada', id, 'implement', 'success')).dispatch).to.deep.equal(['risk-classify']);
        expect((await store.report('ada', id, 'risk-classify', 'risk:high')).dispatch).to.deep.equal(['git-diff']);
        expect((await store.report('ada', id, 'git-diff', 'success')).dispatch).to.deep.equal(['judge']);

        const final = await store.report('ada', id, 'judge', 'verdict:pass', 'artifacts/review.json');
        expect(final.record.run.status).to.equal('succeeded');
        expect(final.record.run.bindings).to.deep.equal({ 'review.passed': 'artifacts/review.json' });
    });

    it('ignores a duplicate report for a node that already finished', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        const id = started.record.run.id;
        await store.report('ada', id, 'implement', 'success');
        const duplicate = await store.report('ada', id, 'implement', 'success');
        expect(duplicate.dispatch).to.deep.equal([]);
        expect(duplicate.record.run.active).to.deep.equal(['risk-classify']);
    });

    it('routes an interrupted node through the graph failure edges', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        const id = started.record.run.id;
        const interrupted = await store.interrupt('ada', id, 'implement');
        expect(interrupted.record.run.status).to.equal('failed');
        expect(interrupted.record.run.bindings).to.have.property('review.skipped');
    });

    it('keeps runs owner-scoped', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        const id = started.record.run.id;
        expect(store.get('grace', id)).to.equal(undefined);
        expect(store.list('grace')).to.deep.equal([]);
        await store.report('grace', id, 'implement', 'success').then(
            () => expect.fail('expected a foreign owner to be rejected'),
            error => expect(error).to.be.instanceOf(QaapWorkflowRunRequestError),
        );
        expect(store.get('ada', id)?.run.active).to.deep.equal(['implement']);
    });

    it('restores unfinished runs from disk after a restart', async () => {
        const started = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        const id = started.record.run.id;
        await store.report('ada', id, 'implement', 'success');

        const restored = new TestStore(directory);
        restored.initialize();
        const unfinished = restored.listUnfinished('ada');
        expect(unfinished).to.have.lengthOf(1);
        expect(unfinished[0].run.id).to.equal(id);
        expect(unfinished[0].run.active).to.deep.equal(['risk-classify']);
        // The definition travels with the run, so the restarted backend can keep routing it.
        expect(unfinished[0].def.id).to.equal('qaap.implement-then-review');

        const resumed = await restored.report('ada', id, 'risk-classify', 'risk:low');
        expect(resumed.record.run.status).to.equal('succeeded');
    });

    it('lists unfinished runs across every owner for boot reconciliation', async () => {
        await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'fix the login bug' } });
        await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'grace', inputs: { task: 'fix the login bug' } });

        // The owner-scoped view must not be used for reconciliation: it only sees one tenant.
        expect(store.listUnfinished()).to.deep.equal([]);
        expect(store.listUnfinished('ada')).to.have.lengthOf(1);
        expect(store.listAllUnfinished().map(record => record.ownerLogin).sort()).to.deep.equal(['ada', 'grace']);
    });

    it('survives a corrupted index instead of throwing on boot', () => {
        fs.writeFileSync(path.join(directory, 'index.json'), '{"version":99}', 'utf8');
        const broken = new TestStore(directory);
        broken.initialize();
        expect(broken.list('ada')).to.deep.equal([]);
    });

    it('migrates a legacy sqlite index row atomically to run:<id> rows and deletes index', async () => {
        const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-workflow-migrate-'));
        try {
            const first = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'one' } });
            const second = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'grace', inputs: { task: 'two' } });
            const legacyStore = new QaapSqliteStore({
                databasePath: resolveQaapSqlitePath(path.join(legacyDir, 'index.json')),
                namespace: 'workflow-runs',
            });
            legacyStore.replace([['index', { version: 1, runs: [first.record, second.record] }]]);

            const migrated = new TestStore(legacyDir);
            migrated.initialize();

            expect(migrated.get('ada', first.record.run.id)?.inputs.task).to.equal('one');
            expect(migrated.get('grace', second.record.run.id)?.inputs.task).to.equal('two');
            expect(legacyStore.get('index')).to.equal(undefined);
            expect(legacyStore.get(`run:${first.record.run.id}`)).to.not.equal(undefined);
            expect(legacyStore.get(`run:${second.record.run.id}`)).to.not.equal(undefined);
            expect(legacyStore.hasKeyWithPrefix('run:')).to.equal(true);
        } finally {
            QaapSqliteConnectionRegistry.shared.closeUnder(legacyDir);
            fs.rmSync(legacyDir, { recursive: true, force: true });
        }
    });

    it('writes only changed run rows on mutate and skips sqlite on no-op mutations', async () => {
        const a = await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'a' } });
        await store.start(buildImplementThenReviewWorkflow(), { cwd: '/repo', ownerLogin: 'ada', inputs: { task: 'b' } });

        const sqlite = store.sqlite();
        const calls: Array<{ upserts: string[]; deletes: string[] }> = [];
        const originalApplyBatch = sqlite.applyBatch.bind(sqlite);
        sqlite.applyBatch = ((upserts: ReadonlyArray<readonly [string, unknown]>, deletes: readonly string[]) => {
            calls.push({ upserts: upserts.map(([key]) => key), deletes: [...deletes] });
            return originalApplyBatch(upserts, deletes);
        }) as typeof sqlite.applyBatch;

        await store.report('ada', a.record.run.id, 'implement', 'success');
        expect(calls).to.deep.equal([{ upserts: [`run:${a.record.run.id}`], deletes: [] }]);

        calls.length = 0;
        await store.report('ada', a.record.run.id, 'implement', 'success');
        expect(calls).to.deep.equal([]);
    });
});
