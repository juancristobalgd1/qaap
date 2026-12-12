// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapPushDrainer } from './qaap-push-drainer';
import { QaapSelfRepairDrainer } from './qaap-self-repair-drainer';
import { QaapWorkHubRoutineScheduler } from './qaap-work-hub-routine-scheduler';
import { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';
import type { QaapDelegateRequest } from '../common/qaap-agent-delegation-protocol';
import type { QaapDelegationCallerContext } from './qaap-agent-delegation-service';
import { QaapPullRequestWatchService } from './qaap-pull-request-watch-service';
import { QaapJobRuntime } from './qaap-job-runtime';
import { FakeStore, makeService, parentConversation, useDelegationFlag } from './test/qaap-agent-delegation-fake-store';

/** Deploy drain on: the gate every background loop consults. */
function drainingGate(): QaapBackgroundWorkGate {
    const gate = new QaapBackgroundWorkGate();
    gate.setDeployDraining(true);
    return gate;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function dueRoutine(overrides: Partial<QaapWorkHubRoutine> = {}): QaapWorkHubRoutine {
    return {
        id: 'routine-1',
        ownerLogin: 'alice',
        title: 'Nightly',
        prompt: 'run',
        cwd: '/repo',
        trigger: 'interval',
        intervalHours: 24,
        enabled: true,
        lastRunAt: Date.now() - 2 * DAY_MS,
        scheduledFrom: Date.now() - 3 * DAY_MS,
        createdAt: 1,
        updatedAt: 1,
        ...overrides,
    };
}

describe('Background loops follow the deploy drain gate', function (): void {
    this.timeout(10_000);

    describe('routine scheduler', () => {
        /** A real store over an in-memory "SQLite" so a restart can reload what was persisted. */
        function openStore(persisted: { routines: QaapWorkHubRoutine[] }): QaapWorkHubRoutineStore {
            const store = Object.create(QaapWorkHubRoutineStore.prototype) as QaapWorkHubRoutineStore;
            Object.assign(store, {
                routines: new Map<string, QaapWorkHubRoutine>(),
                onDidChangeEmitter: { fire: (): void => undefined },
                sqliteStore: {
                    migrateLegacy: () => undefined,
                    get: () => persisted,
                    replace: (entries: Array<[string, { routines: QaapWorkHubRoutine[] }]>) => { persisted.routines = entries[0][1].routines; },
                },
            });
            (store as unknown as { loadFromDisk(): void }).loadFromDisk();
            return store;
        }

        function scheduler(store: QaapWorkHubRoutineStore, gate: QaapBackgroundWorkGate | undefined): { scheduler: QaapWorkHubRoutineScheduler; runs: string[] } {
            const runs: string[] = [];
            const instance = Object.create(QaapWorkHubRoutineScheduler.prototype) as QaapWorkHubRoutineScheduler;
            Object.assign(instance, {
                store,
                workGate: gate,
                ticking: false,
                runner: {
                    runNow: (id: string) => {
                        runs.push(id);
                        store.markRunStarted(id, `task-${runs.length}`);
                    },
                },
            });
            return { scheduler: instance, runs };
        }

        it('a tick while draining starts nothing', async () => {
            const store = openStore({ routines: [dueRoutine()] });
            const { scheduler: instance, runs } = scheduler(store, drainingGate());
            await instance.tick();
            await instance.tick();
            expect(runs).to.deep.equal([]);
        });

        it('a routine due during the outage runs exactly once after the restart', async () => {
            const persisted = { routines: [dueRoutine()] };
            // Old process: draining, the routine becomes due and nothing starts.
            const before = scheduler(openStore(persisted), drainingGate());
            await before.scheduler.tick();
            expect(before.runs).to.deep.equal([]);

            // New process: the store reloads the persisted lastRunAt; the first tick runs it, later ticks do not.
            const after = scheduler(openStore(persisted), new QaapBackgroundWorkGate());
            await after.scheduler.tick();
            await after.scheduler.tick();
            await after.scheduler.tick();
            expect(after.runs).to.deep.equal(['routine-1']);

            // A further restart right after the run: lastRunAt is persisted, so it is not due again.
            const again = scheduler(openStore(persisted), new QaapBackgroundWorkGate());
            await again.scheduler.tick();
            expect(again.runs).to.deep.equal([]);
        });

        it('a cron slot missed during the outage runs once after the restart', async () => {
            const persisted = { routines: [dueRoutine({ trigger: 'cron', cronExpression: '* * * * *', timezone: 'UTC', lastRunAt: Date.now() - 3_600_000 })] };
            const after = scheduler(openStore(persisted), new QaapBackgroundWorkGate());
            await after.scheduler.tick();
            await after.scheduler.tick();
            expect(after.runs).to.deep.equal(['routine-1']);
        });
    });

    describe('job runtime', () => {
        it('a drain while draining starts no queued job and starts it once the gate reopens', () => {
            let spawned = 0;
            const runtime = Object.create(QaapJobRuntime.prototype) as QaapJobRuntime;
            const gate = drainingGate();
            const jobs = new Map<string, unknown>([['job-1', { id: 'job-1', state: 'queued', dependsOn: [], createdAt: 1, resourceClass: 'cpu', cwd: '/w', workspaceAccess: 'write' }]]);
            Object.assign(runtime, {
                workGate: gate,
                jobs,
                draining: false,
                stopping: false,
                canStart: () => true,
                replaceJob: (id: string, patch: object) => {
                    const next = { ...(jobs.get(id) as object), ...patch };
                    jobs.set(id, next);
                    return next;
                },
                appendOutput: () => undefined,
                onDidChangeJobEmitter: { fire: () => undefined },
                persist: async () => undefined,
                runJob: () => { spawned++; },
                scheduleRetryWake: () => undefined,
            });
            runtime.drainQueue();
            expect(spawned).to.equal(0);
            expect((jobs.get('job-1') as { state: string }).state).to.equal('queued');

            gate.setDeployDraining(false);
            runtime.drainQueue();
            expect(spawned).to.equal(1);
        });
    });

    describe('pull-request watch', () => {
        it('a poll while draining reads nothing from GitHub', async () => {
            let githubCalls = 0;
            const service = Object.create(QaapPullRequestWatchService.prototype) as QaapPullRequestWatchService;
            const watching = { id: 'c1', archived: false, pullRequestWatch: { state: 'watching', mode: 'watch', owner: 'o', repo: 'r', number: 1 } };
            Object.assign(service, {
                workGate: drainingGate(),
                inFlight: new Set<string>(),
                lastPolledAt: new Map<string, number>(),
                store: { conversations: new Map([['c1', watching]]), get: () => watching },
                github: { getPull: async () => { githubCalls++; throw new Error('must not be called'); } },
            });
            await service.sweep();
            await service.pollConversation('c1', Date.now(), true);
            expect(githubCalls).to.equal(0);
        });
    });

    describe('push and self-repair drainers', () => {
        it('the push drainer tick while draining contacts no tenant', async () => {
            let listed = 0;
            const drainer = Object.create(QaapPushDrainer.prototype) as QaapPushDrainer;
            Object.assign(drainer, {
                workGate: drainingGate(),
                ticking: false,
                docker: { listManagedTenantContainers: async () => { listed++; return []; } },
            });
            await drainer.tick();
            expect(listed).to.equal(0);
        });

        it('the self-repair drainer tick while draining empties no outbox and files nothing', async () => {
            let drained = 0;
            let filed = 0;
            const drainer = Object.create(QaapSelfRepairDrainer.prototype) as QaapSelfRepairDrainer;
            Object.assign(drainer, {
                workGate: drainingGate(),
                ticking: false,
                outbox: { drain: () => { drained++; return []; } },
                reporter: { file: async () => { filed++; } },
                docker: { isBackendPerTenantEnabled: () => false },
            });
            await drainer.tick();
            expect(drained).to.equal(0);
            expect(filed).to.equal(0);
        });
    });

    describe('delegation service', () => {
        useDelegationFlag();

        it('a child delegated while draining only queues, and starts after the gate reopens', async () => {
            const store = new FakeStore();
            store.conversations.set('parent', parentConversation());
            const { service } = makeService(store);
            const gate = drainingGate();
            (service as unknown as { workGate: QaapBackgroundWorkGate }).workGate = gate;

            const ctx: QaapDelegationCallerContext = { parentConversationId: 'parent', ownerLogin: 'alice', parentTurnId: 'turn-1' };
            const { child } = await service.delegate(ctx, { prompt: 'do a part', title: 'part' } as QaapDelegateRequest);
            expect(child.state).to.equal('queued');
            expect(store.posted).to.have.length(0);

            gate.setDeployDraining(false);
            service.reconcile();
            expect(store.posted).to.have.length(1);
        });
    });

    describe('deploy drain wiring', () => {
        it('the task runner forwards the deploy drain flag to the gate', () => {
            const info = console.info;
            console.info = (): void => undefined;
            try {
                const gate = new QaapBackgroundWorkGate();
                const runner = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
                Object.assign(runner, { workGate: gate, drainingForDeploy: false, countRunningTasks: () => 0, drainQueuedTasks: () => undefined });
                runner.setDrainingForDeploy(true);
                expect(gate.shouldStartNewWork()).to.equal(false);
                runner.setDrainingForDeploy(false);
                expect(gate.shouldStartNewWork()).to.equal(true);
            } finally {
                console.info = info;
            }
        });
    });
});
