// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';

const ROUTINE: QaapWorkHubRoutine = {
    id: 'routine-1',
    ownerLogin: 'alice',
    title: 'Nightly checks',
    prompt: 'Run the checks',
    cwd: '/repo',
    agent: 'qaiq',
    trigger: 'manual',
    intervalHours: 24,
    enabled: true,
    lastRunState: 'running',
    lastRunTaskId: 'task-1',
    createdAt: 1,
    updatedAt: 1,
};

describe('QaapWorkHubRoutineStore load', () => {
    function storeWith(routines: QaapWorkHubRoutine[]): { store: QaapWorkHubRoutineStore; replace: Array<unknown> } {
        const replace: Array<unknown> = [];
        const store = Object.create(QaapWorkHubRoutineStore.prototype) as QaapWorkHubRoutineStore;
        Object.assign(store, {
            routines: new Map<string, QaapWorkHubRoutine>(),
            sqliteStore: {
                migrateLegacy: () => undefined,
                get: () => ({ routines }),
                replace: (entries: unknown) => replace.push(entries),
            },
        });
        return { store, replace };
    }

    it('turns a routine left running by an earlier backend into failed and persists it', () => {
        const { store, replace } = storeWith([ROUTINE]);
        (store as unknown as { loadFromDisk(): void }).loadFromDisk();

        expect(store.get(ROUTINE.id)?.lastRunState).to.equal('failed');
        expect(replace).to.have.length(1);
    });

    it('keeps completed and failed routines as they are and does not rewrite the store', () => {
        const { store, replace } = storeWith([{ ...ROUTINE, lastRunState: 'completed' }]);
        (store as unknown as { loadFromDisk(): void }).loadFromDisk();

        expect(store.get(ROUTINE.id)?.lastRunState).to.equal('completed');
        expect(replace).to.have.length(0);
    });

    it('drops the untouched demo routines earlier builds seeded, and keeps them once used, edited or user-created', () => {
        const seed: QaapWorkHubRoutine = {
            ...ROUTINE,
            id: 'seed',
            ownerLogin: undefined,
            title: 'Weekly drift check',
            enabled: false,
            lastRunState: undefined,
            lastRunTaskId: undefined,
            scheduledFrom: undefined,
        };
        const userCreatedDisabled: QaapWorkHubRoutine = {
            ...seed,
            id: 'user-disabled',
            title: 'Fix failing CI',
            ownerLogin: 'alice',
            scheduledFrom: 1,
        };
        const { store, replace } = storeWith([
            seed,
            { ...seed, id: 'seed-run', lastRunAt: 5 },
            { ...seed, id: 'seed-edited', updatedAt: 9 },
            userCreatedDisabled,
            { ...ROUTINE, id: 'mine', title: 'Weekly drift check', enabled: true, lastRunState: 'completed' },
        ]);
        (store as unknown as { loadFromDisk(): void }).loadFromDisk();

        expect(store.list().map(routine => routine.id).sort()).to.deep.equal(['mine', 'seed-edited', 'seed-run', 'user-disabled']);
        expect(replace).to.have.length(1);
    });

    it('starts the schedule of a routine stored without one from the load, so it does not fire a missed slot', () => {
        const { store } = storeWith([{ ...ROUTINE, lastRunState: 'completed' }]);
        const before = Date.now();
        (store as unknown as { loadFromDisk(): void }).loadFromDisk();
        expect(store.get(ROUTINE.id)?.scheduledFrom).to.be.at.least(before);
    });
});

describe('QaapWorkHubRoutineStore schedule anchor', () => {
    function emptyStore(): QaapWorkHubRoutineStore {
        const store = Object.create(QaapWorkHubRoutineStore.prototype) as QaapWorkHubRoutineStore;
        Object.assign(store, {
            routines: new Map<string, QaapWorkHubRoutine>(),
            sqliteStore: { replace: () => undefined },
            onDidChangeEmitter: { fire: () => undefined },
        });
        return store;
    }

    it('anchors a new routine at creation and restarts the anchor on resume or a schedule change only', async () => {
        const store = emptyStore();
        const created = store.create({ title: 'T', prompt: 'P', cwd: '/repo', trigger: 'cron', cronExpression: '0 9 * * 1-5', enabled: false });
        expect(created.scheduledFrom).to.equal(created.createdAt);
        const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

        await tick();
        const renamed = store.update(created.id, { title: 'Renamed' })!;
        expect(renamed.scheduledFrom).to.equal(created.scheduledFrom);

        await tick();
        const resumed = store.update(created.id, { enabled: true })!;
        expect(resumed.scheduledFrom).to.be.greaterThan(created.scheduledFrom!);

        await tick();
        const paused = store.update(created.id, { enabled: false })!;
        expect(paused.scheduledFrom).to.equal(resumed.scheduledFrom);

        await tick();
        const rescheduled = store.update(created.id, { cronExpression: '0 10 * * *' })!;
        expect(rescheduled.scheduledFrom).to.be.greaterThan(resumed.scheduledFrom!);
    });

    it('counts every started run', () => {
        const store = emptyStore();
        const created = store.create({ title: 'T', prompt: 'P', cwd: '/repo' });
        expect(created.runCount).to.equal(undefined);
        store.markRunStarted(created.id, 'task-1');
        store.markRunStarted(created.id, 'task-2');
        expect(store.get(created.id)?.runCount).to.equal(2);
    });

    it('keeps a well-formed model, drops a malformed one and clears it on null', () => {
        const store = emptyStore();
        const model = { provider: 'openai' as const, vendor: 'openai', modelId: 'gpt-5' };
        const created = store.create({ title: 'T', prompt: 'P', cwd: '/repo', agent: 'codex', agentModel: model });
        expect(created.agentModel).to.deep.equal(model);
        const malformed = store.create({ title: 'T', prompt: 'P', cwd: '/repo', agentModel: { provider: 'evil', vendor: 'x', modelId: 'y' } as never });
        expect(malformed.agentModel).to.equal(undefined);
        expect(store.update(created.id, { title: 'Renamed' })?.agentModel).to.deep.equal(model);
        expect(store.update(created.id, { agentModel: null })?.agentModel).to.equal(undefined);
    });
});
