// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentQueueFullError } from './qaap-agent-queue-policy';

class TestableQaapAgentTaskRunner extends QaapAgentTaskRunner {
    // Concurrency fixtures do not initialize provider discovery or spawn real agents.
    public override resolveAgentId(): string {
        return 'qaiq';
    }

    public exposeDrainQueuedTasks(): void {
        this.drainQueuedTasks();
    }

    public exposeReorderQueuedTask(id: string, direction: 'up' | 'down', ownerLogin?: string): import('../common/qaap-agent-task').QaapAgentTask | undefined {
        return this.reorderQueuedTask(id, direction, ownerLogin);
    }

    public exposeRestorePersistedIndex(stored: unknown): void {
        this.restorePersistedIndex(stored);
    }

    public exposeReleaseVerificationPass(): void {
        this.releaseVerificationPass();
    }
}

describe('QaapAgentTaskRunner concurrency quota', () => {

    it('rejects queue overflow without storing or spawning rejected requests', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map();
        let spawned = 0;
        let persisted = 0;
        let events = 0;
        Object.assign(runner, {
            tasks, queuedCreateRequests, processes: new Map(),
            maxConcurrentAgents: () => 1,
            ownerAtConcurrencyCap: () => false,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => { persisted++; },
            spawnProcessWhenReady: async () => { spawned++; },
            onDidChangeTaskEmitter: { fire: () => { events++; } }
        });
        const previous = process.env.QAAP_MAX_QUEUED_AGENTS;
        process.env.QAAP_MAX_QUEUED_AGENTS = '1';
        try {
            const request = { command: 'echo test', cwd: '/repo' };
            const first = runner.create(request, 'alice');
            const queued = runner.create(request, 'alice');
            expect(() => runner.create(request, 'bob')).to.throw(QaapAgentQueueFullError);
            expect(tasks.size).to.equal(2);
            expect(queuedCreateRequests.size).to.equal(1);
            expect(spawned).to.equal(1);
            expect(persisted).to.equal(2);
            expect(events).to.equal(2);
            tasks.set(first.id, { ...first, state: 'completed' });
            runner.exposeDrainQueuedTasks();
            expect(tasks.get(queued.id)?.state).to.equal('running');
            expect(runner.create(request, 'bob').state).to.equal('queued');
        } finally {
            if (previous === undefined) {
                delete process.env.QAAP_MAX_QUEUED_AGENTS;
            } else {
                process.env.QAAP_MAX_QUEUED_AGENTS = previous;
            }
        }
    });

    it('queues new tasks when the running cap is reached and drains on completion', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        let spawned = 0;
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: () => undefined },
            maxConcurrentAgents: () => 2,
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => { spawned++; },
        });

        // Own worktree: these fixtures exercise the global/per-user caps, not the shared-tree queue.
        const request = { prompt: 'do work', cwd: '/repo', ownWorkingTree: true };
        const first = runner.create(request);
        const second = runner.create(request);
        const third = runner.create(request);

        expect(first.state).to.equal('running');
        expect(second.state).to.equal('running');
        expect(third.state).to.equal('queued');
        expect(spawned).to.equal(2);

        tasks.set(first.id, { ...first, state: 'completed', finishedAt: Date.now() });
        runner.exposeDrainQueuedTasks();
        expect(tasks.get(third.id)?.state).to.equal('running');
        expect(spawned).to.equal(3);
    });

    it('says why a task waits, announces it once linked, and forgets it when the task starts', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const events: Array<[string, string | undefined]> = [];
        let globalCap = 9;
        let upgradable = true;
        Object.assign(runner, {
            tasks,
            queuedCreateRequests: new Map(),
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: (event: { type: string; task: { waitingFor?: { reason: string } } }) => events.push([event.type, event.task.waitingFor?.reason]) },
            billingStore: { maxConcurrentAgentsForOwner: () => 1, canRaiseConcurrentAgents: () => upgradable, getOrCreateAccount: async () => undefined },
            maxConcurrentAgents: () => globalCap,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => undefined,
        });
        const first = runner.create({ prompt: 'one', cwd: '/repo' }, 'alice');
        const sameProject = runner.create({ prompt: 'two', cwd: '/repo' }, 'alice');
        const otherProject = runner.create({ prompt: 'three', cwd: '/other' }, 'alice');
        globalCap = 1;
        const stranger = runner.create({ prompt: 'four', cwd: '/theirs' }, 'bob');
        expect([first, sameProject, otherProject, stranger].map(task => task.waitingFor)).to.deep.equal([
            undefined, { reason: 'project' }, { reason: 'plan', limit: 1, upgradable: true }, { reason: 'server' },
        ]);
        events.length = 0;
        await new Promise(resolve => setTimeout(resolve, 500));
        expect(events).to.deep.equal([['updated', 'project'], ['updated', 'plan'], ['updated', 'server']]);
        events.length = 0;
        tasks.set(first.id, { ...first, state: 'completed' });
        runner.exposeDrainQueuedTasks();
        expect(tasks.get(sameProject.id)).to.include({ state: 'running', waitingFor: undefined });
        // The one that waited for the plan now waits for the server too: it says so.
        expect(events[0]).to.deep.equal(['created', undefined]);
        globalCap = 9;
        upgradable = false;
        events.length = 0;
        runner.exposeDrainQueuedTasks();
        // The free server took bob's; alice's still waits for her plan, which nothing larger would change.
        expect(tasks.get(stranger.id)?.state).to.equal('running');
        expect(tasks.get(otherProject.id)?.waitingFor).to.deep.equal({ reason: 'plan', limit: 1 });
        expect(events).to.deep.include(['updated', 'plan']);
        // No timer may outlive the test with something to say.
        tasks.clear();
    });

    it('persists queue order, keeps ownership boundaries, and drains the promoted task first', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        const events: Array<{ type: string; id: string }> = [];
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: (event: { type: string; task: { id: string } }) => events.push({ type: event.type, id: event.task.id }) },
            maxConcurrentAgents: () => 1,
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            ownerAtConcurrencyCap: () => false,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => undefined,
        });

        const request = { command: 'echo queued', cwd: '/repo' };
        const running = runner.create({ command: 'echo running', cwd: '/repo' }, 'alice');
        const first = runner.create(request, 'alice');
        const second = runner.create(request, 'alice');
        expect(running.startedAt).to.be.a('number');
        expect(first.startedAt).to.equal(undefined);
        expect(first.queuePosition).to.equal(1);
        expect(second.queuePosition).to.equal(2);

        const moved = runner.exposeReorderQueuedTask(second.id, 'up', 'alice');
        expect(moved?.id).to.equal(second.id);
        expect(tasks.get(second.id)?.queuePosition).to.equal(1);
        expect(tasks.get(first.id)?.queuePosition).to.equal(2);
        expect(events.filter(event => event.type === 'reordered').map(event => event.id)).to.have.members([first.id, second.id]);
        expect(runner.exposeReorderQueuedTask(second.id, 'up', 'bob')).to.equal(undefined);
        expect(runner.exposeReorderQueuedTask(second.id, 'up', 'alice')).to.equal(undefined);

        tasks.set(running.id, { ...running, state: 'completed', finishedAt: Date.now() });
        runner.exposeDrainQueuedTasks();
        expect(tasks.get(second.id)?.state).to.equal('running');
        expect(tasks.get(second.id)?.startedAt).to.be.at.least(second.createdAt);
        expect(tasks.get(first.id)?.state).to.equal('queued');
    });

    it('caps concurrent agents per authenticated user without starving other users', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: () => undefined },
            maxConcurrentAgents: () => 10,          // global cap high — not the limiter here
            maxConcurrentAgentsPerUser: () => 2,    // per-user cap is what should bite
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => undefined,
        });

        // Own worktree: these fixtures exercise the global/per-user caps, not the shared-tree queue.
        const request = { prompt: 'do work', cwd: '/repo', ownWorkingTree: true };
        const a1 = runner.create(request, 'alice');
        const a2 = runner.create(request, 'alice');
        const a3 = runner.create(request, 'alice');
        // alice hits her per-user cap of 2 even though the global cap (10) has plenty of room.
        expect(a1.state).to.equal('running');
        expect(a2.state).to.equal('running');
        expect(a3.state).to.equal('queued');

        // bob is not blocked by alice's backlog — fairness.
        const b1 = runner.create(request, 'bob');
        expect(b1.state).to.equal('running');

        // When one of alice's finishes, her queued task drains in.
        tasks.set(a1.id, { ...a1, state: 'completed', finishedAt: Date.now() });
        runner.exposeDrainQueuedTasks();
        expect(tasks.get(a3.id)?.state).to.equal('running');
    });

    it('uses the signed-in plan concurrent cap when billing peek is warm', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: () => undefined },
            maxConcurrentAgents: () => 16,
            maxConcurrentAgentsPerUser: () => 8,
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => undefined,
            billingStore: {
                maxConcurrentAgentsForOwner: (login: string | undefined) => login === 'alice' ? 4 : 2,
                getOrCreateAccount: async () => undefined,
            },
        });

        // Own worktree: these fixtures exercise the global/per-user caps, not the shared-tree queue.
        const request = { prompt: 'do work', cwd: '/repo', ownWorkingTree: true };
        expect(runner.create(request, 'alice').state).to.equal('running');
        expect(runner.create(request, 'alice').state).to.equal('running');
        expect(runner.create(request, 'alice').state).to.equal('running');
        expect(runner.create(request, 'alice').state).to.equal('running');
        expect(runner.create(request, 'alice').state).to.equal('queued');
        expect(runner.create(request, 'bob').state).to.equal('running');
        expect(runner.create(request, 'bob').state).to.equal('running');
        expect(runner.create(request, 'bob').state).to.equal('queued');
    });

    it('treats Alice and alice as the same concurrent-agent owner', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: () => undefined },
            maxConcurrentAgents: () => 16,
            maxConcurrentAgentsPerUser: () => 2,
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            resolveAgentModelForRequest: () => undefined,
            isDirectory: () => true,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => undefined,
            billingStore: {
                maxConcurrentAgentsForOwner: () => 2,
                getOrCreateAccount: async () => undefined,
            },
        });

        // Own worktree: these fixtures exercise the global/per-user caps, not the shared-tree queue.
        const request = { prompt: 'do work', cwd: '/repo', ownWorkingTree: true };
        expect(runner.create(request, 'Alice').state).to.equal('running');
        expect(runner.create(request, 'alice').state).to.equal('running');
        expect(runner.create(request, 'ALICE').state).to.equal('queued');
    });

    it('restores a queued request and can execute it after a backend restart', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        const queuedCreateRequests = new Map<string, import('../common/qaap-agent-task').QaapCreateAgentTaskRequest>();
        let spawned = 0;
        const request = { prompt: 'resume me', cwd: '/repo', agent: 'qaiq' };
        Object.assign(runner, {
            tasks,
            queuedCreateRequests,
            processes: new Map(),
            onDidChangeTaskEmitter: { fire: () => undefined },
            maxConcurrentAgents: () => 1,
            countRunningTasks: () => [...tasks.values()].filter(task => task.state === 'running').length,
            ownerAtConcurrencyCap: () => false,
            persist: async () => undefined,
            spawnProcessWhenReady: async () => { spawned++; },
        });

        runner.exposeRestorePersistedIndex({
            version: 2,
            tasks: [{
                id: 'queued-1',
                title: 'resume me',
                command: 'resume me',
                cwd: '/repo',
                state: 'queued',
                createdAt: 1,
                ownerLogin: 'alice',
            }],
            queuedRequests: { 'queued-1': request },
        });
        runner.exposeDrainQueuedTasks();

        expect(tasks.get('queued-1')?.state).to.equal('running');
        expect(queuedCreateRequests.has('queued-1')).to.equal(false);
        expect(spawned).to.equal(1);
    });

    it('marks a legacy queued task interrupted when its executable request cannot be reconstructed', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map<string, import('../common/qaap-agent-task').QaapAgentTask>();
        Object.assign(runner, { tasks, queuedCreateRequests: new Map() });

        runner.exposeRestorePersistedIndex([{
            id: 'legacy-queued',
            title: 'legacy',
            command: 'legacy',
            cwd: '/repo',
            state: 'queued',
            createdAt: 1,
        }]);

        expect(tasks.get('legacy-queued')?.state).to.equal('interrupted');
    });

    it('never resumes malformed or mismatched persisted requests', () => {
        for (const request of [true, [], {}, { cwd: '/repo', prompt: 42 },
            { cwd: '/other', prompt: 'work' }, { cwd: 'relative', prompt: 'work' },
            { cwd: '/repo', prompt: '   ' }, { cwd: '/repo', prompt: 'work', command: {} }]) {
            const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
            const tasks = new Map();
            const queuedCreateRequests = new Map();
            Object.assign(runner, { tasks, queuedCreateRequests });
            runner.exposeRestorePersistedIndex({
                version: 2,
                tasks: [{ id: 'q', cwd: '/repo', state: 'queued' }],
                queuedRequests: { q: request }
            });
            expect(tasks.get('q').state).to.equal('interrupted');
            expect(queuedCreateRequests.size).to.equal(0);
        }
    });

    it('does not mistake inherited object properties for saved requests', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map();
        const queuedCreateRequests = new Map();
        Object.assign(runner, { tasks, queuedCreateRequests });
        runner.exposeRestorePersistedIndex({
            version: 2,
            tasks: [{ id: 'q', cwd: '/repo', state: 'queued' }],
            queuedRequests: Object.create({ q: { cwd: '/repo', prompt: 'work' } })
        });
        expect(tasks.get('q').state).to.equal('interrupted');
        expect(queuedCreateRequests.size).to.equal(0);
    });

    it('rejects unsupported index versions before changing task state', () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        const tasks = new Map();
        Object.assign(runner, { tasks, queuedCreateRequests: new Map() });
        expect(() => runner.exposeRestorePersistedIndex({ version: 999, tasks: [] })).to.throw('Unsupported');
        expect(tasks.size).to.equal(0);
    });

    it('queues the extra verification pass when the verification budget is full (REL-3)', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        let verifyCalls = 0;
        let finishState = '';
        Object.assign(runner, {
            activeVerificationPasses: 1,               // already at cap
            verificationPassWaiters: [],
            maxConcurrentVerificationPasses: () => 1,
            tasks: new Map([['t', { id: 't', state: 'running' }]]),
            verifySuccessfulAgentTask: async () => { verifyCalls++; return undefined; },
            reviewSuccessfulAgentTask: async () => undefined,
            finishTask: (_id: string, state: string) => { finishState = state; },
        });

        const pending = (runner as unknown as { finishSuccessfulTaskAfterVerification(task: unknown, code: number): Promise<void> })
            .finishSuccessfulTaskAfterVerification({ id: 't' }, 0);
        await Promise.resolve();
        expect(verifyCalls).to.equal(0);
        expect(finishState).to.equal('');
        runner.exposeReleaseVerificationPass();
        await pending;
        expect(verifyCalls).to.equal(1);
        expect(finishState).to.equal('completed');
    });

    it('runs verification when the budget has room and releases the slot (REL-3)', async () => {
        const runner = Object.create(TestableQaapAgentTaskRunner.prototype) as TestableQaapAgentTaskRunner;
        let verifyCalls = 0;
        Object.assign(runner, {
            activeVerificationPasses: 0,
            verificationPassWaiters: [],
            maxConcurrentVerificationPasses: () => 2,
            tasks: new Map([['t', { id: 't', state: 'running' }]]),
            verifySuccessfulAgentTask: async () => { verifyCalls++; return undefined; },
            finishTask: () => undefined,
        });

        await (runner as unknown as { finishSuccessfulTaskAfterVerification(task: unknown, code: number): Promise<void> })
            .finishSuccessfulTaskAfterVerification({ id: 't' }, 0);

        expect(verifyCalls).to.equal(1);
        expect((runner as unknown as { activeVerificationPasses: number }).activeVerificationPasses).to.equal(0);
    });
});
